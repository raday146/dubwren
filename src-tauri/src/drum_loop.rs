//! The Drum Loop slot's commands (SPEC §4.8.11, §4.8.14, Appendix A.1): load a loop as an aux
//! track, align it against the drums guide, nudge it, take it out again.
//!
//! Each command changes `project.json` in one write, so the UI can take it as one undo step and a
//! reopened project has it. The engine only measures (`layer.import`, `hybrid.checkLoop`,
//! `hybrid.align`); core decides what the measurement changes in the document.

use std::fs;
use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, State};

use crate::engine::{Engine, EngineError, ProgressListener};
use crate::hybrid_bus::{create_bus, forget_in_bus, set_key, touch};
use crate::layers;
use crate::project;
use crate::separate::commands::{project_dir, TauriSink};
use crate::separate::errors::{SepError, CANCELLED};
use crate::separate::queue::Queues;
use crate::separate::service::{JobSink, Progress, Registry};

const IMPORT_TIMEOUT: Duration = Duration::from_secs(300);
const CHECK_TIMEOUT: Duration = Duration::from_secs(120);
const ALIGN_TIMEOUT: Duration = Duration::from_secs(120);

/// The loop's default trim (§4.8.11 step 5).
const LOOP_TRIM_DB: f64 = -6.0;
/// The nudge limit of §4.8.14, in ms either way.
const NUDGE_LIMIT_MS: f64 = 50.0;
/// Two placements closer than this (lags are stored to 6 decimals) are the same one.
const SAME_PLACE_SEC: f64 = 1e-6;
/// Below this an alignment is not applied unless the user picks a lag (§4.8.14).
const CONFIDENT: f64 = 0.5;
/// A loop played from the start of its file is seam-treated by a fade (§4.4.4).
const FADE_SEAM: (&str, u32) = ("fade", 220);

pub(crate) const NO_LOOP: &str = "This project has no drum loop.";
const NOT_OPEN: &str = "This project has not been opened yet.";

/// Reports a job's phase (`job://progress`).
pub(crate) type Report<'a> = &'a dyn Fn(&'static str, u32);

pub(crate) fn failed(code: &'static str, message: impl Into<String>) -> SepError {
    SepError::new(code, message, true)
}

pub(crate) fn engine_err(code: &'static str, err: EngineError) -> SepError {
    match err {
        EngineError::Rpc { message, .. } => failed(code, message),
        other => failed(code, format!("The engine stopped: {other}.")),
    }
}

/// How often a running job looks for the engine's next progress notification.
const PROGRESS_POLL: Duration = Duration::from_millis(50);

/// An engine call whose progress notifications (phase, fraction) reach `on_progress` on this
/// thread, where a job's [`Report`] lives.
pub(crate) fn call_reporting(
    engine: &Engine,
    method: &str,
    params: Value,
    timeout: Duration,
    on_progress: &dyn Fn(&str, f64),
) -> Result<Value, EngineError> {
    reporting(on_progress, |listener| {
        engine.call_with_progress(method, params, timeout, listener)
    })
}

/// [`call_reporting`] for [`Engine::call_cancellable`].
pub(crate) fn call_cancellable_reporting<C: FnOnce()>(
    engine: &Engine,
    method: &str,
    params: Value,
    timeout: Duration,
    cancel: &AtomicBool,
    on_turn: impl FnOnce() -> C + Send,
    on_progress: &dyn Fn(&str, f64),
) -> Result<Value, EngineError> {
    reporting(on_progress, |listener| {
        engine.call_cancellable(method, params, timeout, listener, cancel, on_turn)
    })
}

fn reporting(
    on_progress: &dyn Fn(&str, f64),
    call: impl FnOnce(ProgressListener) -> Result<Value, EngineError> + Send,
) -> Result<Value, EngineError> {
    let (tx, rx) = mpsc::channel::<(String, f64)>();
    let tx = Mutex::new(tx);
    let listener: ProgressListener = Arc::new(move |p| {
        if let (Some(phase), Some(fraction)) = (p["phase"].as_str(), p["fraction"].as_f64()) {
            let _ = tx.lock().map(|tx| tx.send((phase.to_owned(), fraction)));
        }
    });
    thread::scope(|scope| {
        let call = scope.spawn(|| call(listener));
        loop {
            match rx.recv_timeout(PROGRESS_POLL) {
                Ok((phase, fraction)) => on_progress(&phase, fraction),
                Err(RecvTimeoutError::Timeout) if !call.is_finished() => {}
                Err(_) => break,
            }
        }
        call.join().unwrap_or(Err(EngineError::Crashed))
    })
}

// ---- the document ---------------------------------------------------------------------------

fn loop_index(doc: &Value) -> Option<usize> {
    doc["tracks"]
        .as_array()?
        .iter()
        .position(|t| t["kind"] == "aux" && t["drumLoop"].is_object())
}

pub(crate) fn loop_track(doc: &mut Value) -> Result<&mut Value, String> {
    let index = loop_index(doc).ok_or(NO_LOOP)?;
    Ok(&mut doc["tracks"][index])
}

/// The drums guide a loop is aligned against: the stem track a Drum Replacement run muted.
fn guide_id(doc: &Value) -> Result<String, String> {
    let tracks = doc["tracks"].as_array().into_iter().flatten();
    tracks
        .filter(|t| t["kind"] == "stem")
        .filter_map(|t| t["id"].as_str())
        .find(|id| id.ends_with(".guide"))
        .map(str::to_owned)
        .ok_or_else(|| {
            "This project has no drums guide to align a loop against. Prep it with Drum \
             Replacement first."
                .to_owned()
        })
}

/// `offsetSec = align.lagSec + nudgeMs / 1000` (§4.8.14), where `lagSec` counts as 0 while there
/// is no alignment. A track cannot start before the song does (§4.5), so never below 0.
fn place(track: &mut Value) {
    track["offsetSec"] = json!(placement(&track["drumLoop"]));
}

fn placement(drum: &Value) -> f64 {
    let lag = drum["align"]["lagSec"].as_f64().unwrap_or(0.0);
    let nudge = drum["nudgeMs"].as_f64().unwrap_or(0.0);
    (lag + nudge / 1000.0).max(0.0)
}

/// Projects saved before a drag set a new base (§4.8.14) can have an `offsetSec` that is not
/// `placement`. The base becomes where the loop sits without its nudge, so that the next nudge
/// moves it from there. A base cannot be below 0, so a loop dragged to within its old nudge of
/// the song's start is the one case where the first nudge moves it by another amount.
fn adopt_old_drag(track: &mut Value) {
    let offset = track["offsetSec"].as_f64().unwrap_or(0.0);
    let drum = &mut track["drumLoop"];
    if (offset - placement(drum)).abs() < SAME_PLACE_SEC {
        return;
    }
    if !drum["align"].is_object() {
        drum["align"] = json!({ "confidence": 0.0, "method": "manual", "alternatives": [] });
    }
    let nudge = drum["nudgeMs"].as_f64().unwrap_or(0.0);
    drum["align"]["lagSec"] = json!((offset - nudge / 1000.0).max(0.0));
}

/// What a loaded loop becomes.
pub(crate) struct NewLoop<'a> {
    id: &'a str,
    name: &'a str,
    file: &'a str,
    /// The end of the loop region when the loop is cut to whole bars, in seconds.
    end_sec: Option<f64>,
    /// The loop's own tempo as `hybrid.checkLoop` measured it, when it could (§4.8.14).
    loop_bpm: Option<f64>,
}

/// The loop as an aux track with its `drumLoop`; a loop already there is replaced, and the guide
/// stays muted (§4.8.11 step 5). A Hybrid Bus that already exists gets the loop as its key track;
/// otherwise one is created.
pub(crate) fn add_loop(doc: &mut Value, new: &NewLoop) -> Result<(), String> {
    let guide = guide_id(doc)?;
    remove_loop(doc);
    let tracks = doc["tracks"]
        .as_array_mut()
        .ok_or("The project has no tracks.")?;
    if let Some(track) = tracks.iter_mut().find(|t| t["id"] == guide.as_str()) {
        track["mute"] = json!(true);
    }
    let mut region = json!({ "enabled": true });
    if let Some(end) = new.end_sec {
        region["startSec"] = json!(0.0);
        region["endSec"] = json!(end);
    }
    let mut drum_loop = json!({
        "guideTrackId": guide,
        "align": null,
        "nudgeMs": 0.0,
        "seam": { "mode": FADE_SEAM.0, "samples": FADE_SEAM.1 },
    });
    if let Some(bpm) = new.loop_bpm {
        drum_loop["loopBpm"] = json!(bpm);
    }
    tracks.push(json!({
        "id": new.id,
        "kind": "aux",
        "name": new.name,
        "file": new.file,
        "variant": "raw",
        "color": "stem.aux",
        "trimDb": LOOP_TRIM_DB,
        "faderDb": 0.0,
        "pan": 0.0,
        "hpf": { "enabled": false, "freqHz": 20.0 },
        "lpf": { "enabled": false, "freqHz": 20000.0 },
        "mute": false,
        "solo": false,
        "offsetSec": 0.0,
        "loop": region,
        "drumLoop": drum_loop,
    }));
    if doc["hybridBus"].is_object() {
        set_key(&mut doc["hybridBus"], new.id);
        Ok(())
    } else {
        create_bus(doc)
    }
}

/// Takes the drum loop out of the document, and whatever the Hybrid Bus says about it. The loop's
/// file stays in `layers/`, so undoing the removal has something to play.
fn remove_loop(doc: &mut Value) -> bool {
    let Some(index) = loop_index(doc) else {
        return false;
    };
    let removed = doc["tracks"]
        .as_array_mut()
        .map(|tracks| tracks.remove(index));
    let id = removed
        .as_ref()
        .and_then(|t| t["id"].as_str())
        .unwrap_or_default();
    forget_in_bus(doc, id);
    true
}

/// Applies an alignment: the lag is the placement (the nudge starts again from zero), whoever
/// found it. `method` stays `auto`, also for a lag the user picked from the alternatives.
fn apply_align(
    doc: &mut Value,
    lag_sec: f64,
    confidence: f64,
    alternatives: &Value,
) -> Result<(), String> {
    let track = loop_track(doc)?;
    track["drumLoop"]["align"] = json!({
        "lagSec": lag_sec,
        "confidence": confidence,
        "method": "auto",
        "alternatives": alternatives,
    });
    track["drumLoop"]["nudgeMs"] = json!(0.0);
    place(track);
    Ok(())
}

/// Keeps an alignment run that was not confident enough to apply: its confidence and lags, for
/// the user to pick from. The loop stays where it is (the lag it is placed at, 0 if none, and
/// its nudge), so `offsetSec` does not change without a user action (§4.8.14).
fn record_alignment(doc: &mut Value, confidence: f64, alternatives: &Value) -> Result<(), String> {
    let track = loop_track(doc)?;
    let align = &mut track["drumLoop"]["align"];
    if align.is_object() {
        align["confidence"] = json!(confidence);
        align["alternatives"] = alternatives.clone();
    } else {
        *align = json!({
            "lagSec": 0.0,
            "confidence": confidence,
            "method": "auto",
            "alternatives": alternatives,
        });
    }
    Ok(())
}

/// The confidence and alternatives stored by the alignment a lag was picked from. The lag must be
/// one of those alternatives: the engine is not asked again, so nothing else has a confidence.
fn picked_alignment(doc: &Value, lag_sec: f64) -> Result<(f64, Value), String> {
    let index = loop_index(doc).ok_or(NO_LOOP)?;
    let align = &doc["tracks"][index]["drumLoop"]["align"];
    let alternatives = align["alternatives"].as_array().ok_or(
        "This loop has not been aligned yet. Run Auto-align first, then pick one of its lags.",
    )?;
    // Lags are stored to 6 decimals; a number from the UI round-trips to well within this.
    if !alternatives
        .iter()
        .filter_map(Value::as_f64)
        .any(|lag| (lag - lag_sec).abs() < 5e-7)
    {
        return Err(
            "That lag is not one of the lags Auto-align offered. Pick one of those.".into(),
        );
    }
    let confidence = align["confidence"]
        .as_f64()
        .ok_or("The stored alignment has no confidence.")?;
    Ok((confidence, align["alternatives"].clone()))
}

/// A nudge is the user's edit: the placement is theirs from then on, so an alignment becomes
/// `manual` and a Hybrid Bus is told (`touched`, §4.8.13 H3).
fn apply_nudge(doc: &mut Value, ms: f64) -> Result<(), String> {
    if !ms.is_finite() || ms.abs() > NUDGE_LIMIT_MS {
        return Err(format!(
            "A nudge is at most {NUDGE_LIMIT_MS} ms either way."
        ));
    }
    let track = loop_track(doc)?;
    let id = track["id"].as_str().unwrap_or_default().to_owned();
    adopt_old_drag(track);
    track["drumLoop"]["nudgeMs"] = json!(ms);
    if track["drumLoop"]["align"].is_object() {
        track["drumLoop"]["align"]["method"] = json!("manual");
    }
    place(track);
    touch(doc, &format!("/tracks/{id}/drumLoop/nudgeMs"));
    Ok(())
}

// ---- the commands' work ---------------------------------------------------------------------

pub(crate) fn read_document(project: &Path) -> Result<Value, String> {
    project::read(project)?.ok_or_else(|| NOT_OPEN.to_owned())
}

/// `layers/<id>.*`: what `layer.import` wrote for a loop that was refused.
fn discard(project: &Path, id: &str) {
    let prefix = format!("{id}.");
    let layers = project.join("layers");
    for entry in fs::read_dir(&layers).into_iter().flatten().flatten() {
        if entry.file_name().to_string_lossy().starts_with(&prefix) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn strings(value: &Value) -> impl Iterator<Item = String> + '_ {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|w| w.as_str().map(str::to_owned))
}

/// Loads `input` as the project's drum loop (§4.8.11 steps 2, 3 and 5): conforms and copies it
/// under `layers/`, refuses a loop more than 1 % off the project's tempo, cuts its length to whole
/// bars and adds the aux track. Returns `{ id, name, file, trackFile, bars, loopBpm, warnings }`.
///
/// # Errors
/// The reason, worded for the user: no guide, no tempo, a loop at another tempo, or the engine's.
pub fn load(
    engine: &Engine,
    project: &Path,
    input: &Path,
    report: Report<'_>,
) -> Result<Value, SepError> {
    let doc = read_document(project).map_err(|m| failed("E_LOOP_FAILED", m))?;
    guide_id(&doc).map_err(|m| SepError::new("E_LOOP_NO_GUIDE", m, false))?;
    let bpm = doc["bpm"]["value"].as_f64().ok_or_else(|| {
        SepError::new(
            "E_LOOP_NO_TEMPO",
            "Set the project's tempo before loading a loop.",
            false,
        )
    })?;
    report("importing", 10);
    let id = layers::new_id(project);
    let added = engine
        .call_with_timeout(
            "layer.import",
            json!({ "input": input, "projectDir": project, "id": id }),
            IMPORT_TIMEOUT,
        )
        .map_err(|e| engine_err("E_LOOP_FAILED", e))?;
    let result = checked(engine, project, &id, &added, bpm, report);
    if result.is_err() {
        discard(project, &id);
    }
    result
}

/// The rest of `load`, once the loop's file is in `layers/`; the caller removes it on an error.
fn checked(
    engine: &Engine,
    project: &Path,
    id: &str,
    added: &Value,
    bpm: f64,
    report: Report<'_>,
) -> Result<Value, SepError> {
    let file = added["file"]
        .as_str()
        .ok_or_else(|| failed("E_LOOP_FAILED", "The engine's layer reply has no `file`."))?;
    let name = added["name"].as_str().unwrap_or("Drum loop");
    report("checking", 50);
    let check = engine
        .call_with_timeout(
            "hybrid.checkLoop",
            json!({ "wav": project.join(file), "bpm": bpm }),
            CHECK_TIMEOUT,
        )
        .map_err(|e| engine_err("E_LOOP_FAILED", e))?;
    if check["blocked"] == true {
        let message = check["message"]
            .as_str()
            .unwrap_or("This loop is at another tempo.");
        return Err(SepError::new("E_LOOP_TEMPO", message, false));
    }
    let bars = check["bars"].as_u64().unwrap_or(1);
    #[allow(clippy::cast_precision_loss)]
    let whole_bars = bars as f64 * 4.0 * 60.0 / bpm;
    let end_sec =
        (whole_bars <= check["lengthSec"].as_f64().unwrap_or(0.0) + 1e-4).then_some(whole_bars);
    let track_file =
        layers::track_file(engine, project, name, file).map_err(|m| failed("E_LOOP_FAILED", m))?;
    report("adding", 90);
    project::update(project, |doc| {
        add_loop(
            doc,
            &NewLoop {
                id,
                name,
                file,
                end_sec,
                loop_bpm: check["loopBpm"].as_f64(),
            },
        )
    })
    .map_err(|m| failed("E_LOOP_FAILED", m))?;
    let warnings: Vec<String> = strings(&added["warnings"])
        .chain(strings(&check["warnings"]))
        .collect();
    Ok(json!({
        "id": id,
        "name": name,
        "file": file,
        "trackFile": track_file,
        "bars": bars,
        "loopBpm": check["loopBpm"],
        "warnings": warnings,
    }))
}

/// Aligns the drum loop against the guide (§4.8.11 step 4). A lag with a confidence below 0.5 is
/// not applied. `lag_sec` is a lag the user picked from the stored alternatives: it is applied
/// whatever the confidence, without running the engine again. Returns `{ lagSec, confidence, alternatives, applied }`.
///
/// # Errors
/// The reason, worded for the user: no loop, no tempo, a picked lag that was not offered, or the
/// engine's.
pub fn align(
    engine: &Engine,
    project: &Path,
    lag_sec: Option<f64>,
    report: Report<'_>,
) -> Result<Value, SepError> {
    if lag_sec.is_some_and(|lag| !lag.is_finite() || lag < 0.0) {
        return Err(SepError::new(
            "E_ALIGN_BAD_LAG",
            "That is not a lag.",
            false,
        ));
    }
    let doc = read_document(project).map_err(|m| failed("E_ALIGN_FAILED", m))?;
    let id = loop_index(&doc)
        .and_then(|i| doc["tracks"][i]["id"].as_str().map(str::to_owned))
        .ok_or_else(|| SepError::new("E_ALIGN_NO_LOOP", NO_LOOP, false))?;
    if let Some(lag) = lag_sec {
        // A picked lag only applies what the last alignment found: no engine run.
        let (confidence, alternatives) =
            picked_alignment(&doc, lag).map_err(|m| SepError::new("E_ALIGN_BAD_LAG", m, false))?;
        project::update(project, |doc| {
            apply_align(doc, lag, confidence, &alternatives)?;
            // The user's placement: Auto-Match in `fill` mode leaves it there.
            touch(doc, &format!("/tracks/{id}/offsetSec"));
            Ok(())
        })
        .map_err(|m| failed("E_ALIGN_FAILED", m))?;
        return Ok(json!({
            "lagSec": lag,
            "confidence": confidence,
            "alternatives": alternatives,
            "applied": true,
        }));
    }
    report("aligning", 10);
    let found = engine
        .call_with_timeout(
            "hybrid.align",
            json!({ "doc": doc, "projectDir": project, "trackId": id }),
            ALIGN_TIMEOUT,
        )
        .map_err(|e| engine_err("E_ALIGN_FAILED", e))?;
    let bad = || {
        failed(
            "E_ALIGN_FAILED",
            "The engine's alignment reply is incomplete.",
        )
    };
    let lag = found["lagSec"].as_f64().ok_or_else(bad)?;
    let confidence = found["confidence"].as_f64().ok_or_else(bad)?;
    let applied = (confidence >= CONFIDENT).then_some(lag);
    project::update(project, |doc| match applied {
        Some(lag) => apply_align(doc, lag, confidence, &found["alternatives"]),
        None => record_alignment(doc, confidence, &found["alternatives"]),
    })
    .map_err(|m| failed("E_ALIGN_FAILED", m))?;
    Ok(json!({
        "lagSec": lag,
        "confidence": confidence,
        "alternatives": found["alternatives"],
        "applied": applied.is_some(),
    }))
}

/// `drum_loop_set_nudge`: the loop's nudge, ±50 ms.
///
/// # Errors
/// A user-facing message: no loop, or a nudge out of range.
pub fn set_nudge(project: &Path, ms: f64) -> Result<(), String> {
    project::update(project, |doc| apply_nudge(doc, ms))
}

/// `drum_loop_clear`: takes the loop out of the project (nothing to do when there is none).
///
/// # Errors
/// A user-facing message when the project cannot be written.
pub fn clear(project: &Path) -> Result<(), String> {
    let doc = read_document(project)?;
    if loop_index(&doc).is_none() {
        return Ok(());
    }
    project::update(project, |doc| {
        remove_loop(doc);
        Ok(())
    })
}

// ---- Tauri ----------------------------------------------------------------------------------

/// Runs `work` in an engine slot and reports its single outcome to `sink`.
fn run_job<W>(
    job_id: &str,
    queues: &Queues,
    control: &crate::separate::run::JobControl,
    sink: &dyn JobSink,
    kind: &'static str,
    work: W,
) where
    W: FnOnce(Report<'_>, &AtomicBool) -> Result<Value, SepError>,
{
    let outcome = match queues.engine.acquire(control.flag()) {
        None => Err(SepError::new(CANCELLED, "Cancelled.", true)),
        Some(_slot) => {
            let report = |phase, pct| {
                sink.progress(&Progress {
                    job_id: job_id.to_owned(),
                    kind,
                    phase,
                    pct,
                    eta_sec: None,
                    project_id: None,
                });
            };
            work(&report, control.flag())
        }
    };
    match outcome {
        Ok(result) => sink.done(job_id, &result),
        Err(err) => sink.error(job_id, &err),
    }
}

pub(crate) fn start<W>(
    app: AppHandle,
    queues: &State<'_, Arc<Queues>>,
    registry: &State<'_, Arc<Registry>>,
    kind: &'static str,
    project_id: &str,
    work: W,
) -> Value
where
    W: FnOnce(Report<'_>) -> Result<Value, SepError> + Send + 'static,
{
    start_cancellable(app, queues, registry, kind, project_id, |report, _| {
        work(report)
    })
}

/// [`start`] for work that stops when `job_cancel` sets the flag it gets.
pub(crate) fn start_cancellable<W>(
    app: AppHandle,
    queues: &State<'_, Arc<Queues>>,
    registry: &State<'_, Arc<Registry>>,
    kind: &'static str,
    project_id: &str,
    work: W,
) -> Value
where
    W: FnOnce(Report<'_>, &AtomicBool) -> Result<Value, SepError> + Send + 'static,
{
    let (job_id, control) = registry.register(kind, &[project_id.to_owned()]);
    let (queues, registry, id) = (Arc::clone(queues), Arc::clone(registry), job_id.clone());
    thread::spawn(move || {
        run_job(&id, &queues, &control, &TauriSink(app), kind, work);
        registry.finish(&id);
    });
    json!({ "jobId": job_id })
}

/// Loads a WAV or AIFF as the drum loop; progress and the outcome arrive as `job://*` events.
///
/// # Errors
/// A user-facing message when the project is unknown.
#[tauri::command]
pub fn drum_loop_load(
    app: AppHandle,
    engine: State<'_, Arc<Engine>>,
    queues: State<'_, Arc<Queues>>,
    registry: State<'_, Arc<Registry>>,
    project_id: String,
    path: String,
) -> Result<Value, String> {
    let project = project_dir(&project_id)?;
    let engine = Arc::clone(&engine);
    Ok(start(
        app,
        &queues,
        &registry,
        "analyze",
        &project_id,
        move |report| load(&engine, &project, Path::new(&path), report),
    ))
}

/// Aligns the drum loop against the guide, or applies `lag_sec`, a lag picked from the
/// alternatives of an earlier run; progress and the outcome arrive as `job://*` events.
///
/// # Errors
/// A user-facing message when the project is unknown.
#[tauri::command]
pub fn drum_loop_align(
    app: AppHandle,
    engine: State<'_, Arc<Engine>>,
    queues: State<'_, Arc<Queues>>,
    registry: State<'_, Arc<Registry>>,
    project_id: String,
    lag_sec: Option<f64>,
) -> Result<Value, String> {
    let project = project_dir(&project_id)?;
    let engine = Arc::clone(&engine);
    Ok(start(
        app,
        &queues,
        &registry,
        "analyze",
        &project_id,
        move |report| align(&engine, &project, lag_sec, report),
    ))
}

/// Sets the loop's nudge in ms.
///
/// # Errors
/// A user-facing message (see [`set_nudge`]).
#[tauri::command]
pub fn drum_loop_set_nudge(project_id: String, ms: f64) -> Result<(), String> {
    set_nudge(&project_dir(&project_id)?, ms)
}

/// Takes the drum loop out of the project.
///
/// # Errors
/// A user-facing message (see [`clear`]).
#[tauri::command]
pub fn drum_loop_clear(project_id: String) -> Result<(), String> {
    clear(&project_dir(&project_id)?)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn stem(id: &str, mute: bool) -> Value {
        json!({ "id": id, "kind": "stem", "name": id, "file": format!("stems/{id}.wav"),
                "variant": "raw", "mute": mute, "offsetSec": 0.0 })
    }

    pub(crate) fn doc() -> Value {
        json!({
            "tracks": [stem("no_drums", false), stem("drums.guide", false)],
            "hybridBus": null,
        })
    }

    pub(crate) fn new_loop<'a>(id: &'a str, end_sec: Option<f64>) -> NewLoop<'a> {
        NewLoop {
            id,
            name: "break",
            file: "layers/aux-1.wav",
            end_sec,
            loop_bpm: Some(92.4),
        }
    }

    pub(crate) fn with_loop() -> Value {
        let mut doc = doc();
        add_loop(&mut doc, &new_loop("aux-1", None)).unwrap();
        doc
    }

    fn the_loop(doc: &Value) -> &Value {
        &doc["tracks"][loop_index(doc).unwrap()]
    }

    #[test]
    fn a_loaded_loop_is_a_looping_aux_track_under_the_muted_guide() {
        let doc = with_loop();
        let track = the_loop(&doc);
        assert_eq!(track["kind"], "aux");
        assert_eq!(track["trimDb"], -6.0);
        assert_eq!(track["loop"], json!({ "enabled": true }));
        assert_eq!(track["offsetSec"], 0.0);
        assert_eq!(
            track["drumLoop"],
            json!({ "guideTrackId": "drums.guide", "align": null, "nudgeMs": 0.0,
                    "loopBpm": 92.4, "seam": { "mode": "fade", "samples": 220 } })
        );
        assert_eq!(doc["tracks"][1]["mute"], true, "the guide stays muted");
    }

    #[test]
    fn a_loop_whose_tempo_could_not_be_measured_has_no_loop_bpm() {
        let mut doc = doc();
        let new = NewLoop {
            loop_bpm: None,
            ..new_loop("aux-1", None)
        };
        add_loop(&mut doc, &new).unwrap();
        assert!(the_loop(&doc)["drumLoop"].get("loopBpm").is_none());
    }

    #[test]
    fn a_loop_cut_to_whole_bars_has_that_region() {
        let mut doc = doc();
        add_loop(&mut doc, &new_loop("aux-1", Some(10.5))).unwrap();
        assert_eq!(
            the_loop(&doc)["loop"],
            json!({ "enabled": true, "startSec": 0.0, "endSec": 10.5 })
        );
    }

    #[test]
    fn a_project_without_a_guide_takes_no_loop() {
        let mut doc = json!({ "tracks": [stem("no_drums", false)], "hybridBus": null });
        let err = add_loop(&mut doc, &new_loop("aux-1", None)).unwrap_err();
        assert!(err.contains("drums guide"), "{err}");
        assert_eq!(doc["tracks"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn a_second_loop_replaces_the_first() {
        let mut doc = with_loop();
        add_loop(&mut doc, &new_loop("aux-2", None)).unwrap();
        let loops: Vec<_> = doc["tracks"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|t| t["kind"] == "aux")
            .collect();
        assert_eq!(loops.len(), 1);
        assert_eq!(loops[0]["id"], "aux-2");
    }

    #[test]
    fn an_alignment_places_the_loop_and_starts_the_nudge_again() {
        let mut doc = with_loop();
        apply_nudge(&mut doc, 12.0).unwrap();
        apply_align(&mut doc, 1.03, 0.9, &json!([1.03, 1.7])).unwrap();
        let track = the_loop(&doc);
        assert_eq!(track["offsetSec"], 1.03);
        assert_eq!(track["drumLoop"]["nudgeMs"], 0.0);
        assert_eq!(
            track["drumLoop"]["align"],
            json!({ "lagSec": 1.03, "confidence": 0.9, "method": "auto",
                    "alternatives": [1.03, 1.7] })
        );
    }

    #[test]
    fn a_picked_lag_is_one_of_the_stored_alternatives_with_their_confidence() {
        let mut doc = with_loop();
        apply_align(&mut doc, 1.0, 0.31, &json!([1.0, 1.25, 1.5])).unwrap();
        let (confidence, alternatives) = picked_alignment(&doc, 1.25).unwrap();
        assert_eq!(confidence, 0.31);
        assert_eq!(alternatives, json!([1.0, 1.25, 1.5]));
        apply_align(&mut doc, 1.25, confidence, &alternatives).unwrap();
        let align = &the_loop(&doc)["drumLoop"]["align"];
        assert_eq!(align["method"], "auto");
        assert_eq!(align["confidence"], 0.31);
        assert_eq!(the_loop(&doc)["offsetSec"], 1.25);
    }

    #[test]
    fn an_uncertain_run_keeps_its_lags_for_picking_and_does_not_move_the_loop() {
        let mut doc = with_loop();
        apply_nudge(&mut doc, 9.0).unwrap();
        record_alignment(&mut doc, 0.2, &json!([1.0, 1.25])).unwrap();
        let track = the_loop(&doc);
        assert_eq!(
            track["offsetSec"], 0.009,
            "placement and nudge are untouched"
        );
        assert_eq!(track["drumLoop"]["nudgeMs"], 9.0);
        assert_eq!(
            track["drumLoop"]["align"],
            json!({ "lagSec": 0.0, "confidence": 0.2, "method": "auto",
                    "alternatives": [1.0, 1.25] })
        );
        assert!(picked_alignment(&doc, 1.25).is_ok());
        // A later uncertain run leaves the lag the loop is placed at, and the method.
        apply_align(&mut doc, 1.0, 0.9, &json!([1.0])).unwrap();
        apply_nudge(&mut doc, 3.0).unwrap();
        record_alignment(&mut doc, 0.1, &json!([2.0])).unwrap();
        let align = &the_loop(&doc)["drumLoop"]["align"];
        assert_eq!(align["lagSec"], 1.0);
        assert_eq!(align["method"], "manual");
        assert_eq!(align["alternatives"], json!([2.0]));
        assert_eq!(the_loop(&doc)["offsetSec"], 1.003);
    }

    #[test]
    fn a_picked_lag_that_was_not_offered_is_refused_in_words() {
        let mut doc = with_loop();
        let err = picked_alignment(&doc, 1.0).unwrap_err();
        assert!(err.contains("Auto-align"), "no alignment yet: {err}");
        apply_align(&mut doc, 1.0, 0.31, &json!([1.0, 1.25])).unwrap();
        let err = picked_alignment(&doc, 1.4).unwrap_err();
        assert!(err.contains("one of the lags"), "{err}");
    }

    #[test]
    fn a_nudge_moves_the_loop_and_makes_the_alignment_manual() {
        let mut doc = with_loop();
        apply_align(&mut doc, 1.0, 0.9, &json!([1.0])).unwrap();
        apply_nudge(&mut doc, -7.0).unwrap();
        let track = the_loop(&doc);
        assert!((track["offsetSec"].as_f64().unwrap() - 0.993).abs() < 1e-12);
        assert_eq!(track["drumLoop"]["align"]["method"], "manual");
        assert_eq!(track["drumLoop"]["align"]["lagSec"], 1.0);
    }

    #[test]
    fn a_nudge_counts_an_unaligned_lag_as_zero_and_never_goes_before_the_song() {
        let mut doc = with_loop();
        apply_nudge(&mut doc, 20.0).unwrap();
        assert_eq!(the_loop(&doc)["offsetSec"], 0.02);
        assert!(the_loop(&doc)["drumLoop"]["align"].is_null());
        apply_nudge(&mut doc, -20.0).unwrap();
        assert_eq!(the_loop(&doc)["offsetSec"], 0.0);
    }

    /// Projects saved before a drag set a new base: the offset is not the lag plus the nudge.
    #[test]
    fn a_nudge_starts_from_where_an_old_project_was_dragged_to() {
        let mut doc = with_loop();
        apply_align(&mut doc, 0.194, 0.9, &json!([0.194, 1.7])).unwrap();
        apply_nudge(&mut doc, 4.0).unwrap();
        loop_track(&mut doc).unwrap()["offsetSec"] = json!(0.5);
        let at = |doc: &Value| the_loop(doc)["offsetSec"].as_f64().unwrap();
        for (ms, expected) in [(5.0, 0.501), (15.0, 0.511), (0.0, 0.496), (-50.0, 0.446)] {
            apply_nudge(&mut doc, ms).unwrap();
            assert!((at(&doc) - expected).abs() < 1e-9, "{ms}: {}", at(&doc));
        }
        let align = &the_loop(&doc)["drumLoop"]["align"];
        assert_eq!(align["method"], "manual");
        assert_eq!(align["alternatives"], json!([0.194, 1.7]));
    }

    #[test]
    fn a_nudge_starts_from_the_drag_of_a_loop_that_was_never_aligned() {
        let mut doc = with_loop();
        loop_track(&mut doc).unwrap()["offsetSec"] = json!(0.5);
        apply_nudge(&mut doc, 2.0).unwrap();
        let track = the_loop(&doc);
        assert_eq!(track["offsetSec"], 0.502);
        assert_eq!(
            track["drumLoop"]["align"],
            json!({ "lagSec": 0.5, "confidence": 0.0, "method": "manual", "alternatives": [] })
        );
    }

    /// The offset is held at 0 there: that is not a drag, and must not become a new base.
    #[test]
    fn a_nudge_held_at_the_songs_start_keeps_its_base() {
        let mut doc = with_loop();
        apply_align(&mut doc, 0.01, 0.9, &json!([0.01])).unwrap();
        apply_nudge(&mut doc, -30.0).unwrap();
        assert_eq!(the_loop(&doc)["offsetSec"], 0.0);
        apply_nudge(&mut doc, 0.0).unwrap();
        assert_eq!(the_loop(&doc)["offsetSec"], 0.01);
    }

    #[test]
    fn a_nudge_is_at_most_50_ms_either_way() {
        let mut doc = with_loop();
        apply_nudge(&mut doc, 50.0).unwrap();
        apply_nudge(&mut doc, -50.0).unwrap();
        for bad in [50.5, -51.0, f64::NAN, f64::INFINITY] {
            assert!(apply_nudge(&mut doc, bad).is_err(), "{bad}");
        }
        assert_eq!(the_loop(&doc)["drumLoop"]["nudgeMs"], -50.0);
    }

    #[test]
    fn nothing_to_nudge_without_a_loop() {
        assert_eq!(apply_nudge(&mut doc(), 5.0).unwrap_err(), NO_LOOP);
    }

    fn with_bus() -> Value {
        let mut doc = doc();
        doc["hybridBus"] = json!({
            "members": ["no_drums"], "keyTrackId": null, "duckTargetIds": ["no_drums"],
            "inserts": {}, "room": { "sends": {} }, "touched": ["/tracks/no_drums/trimDb"],
        });
        add_loop(&mut doc, &new_loop("aux-1", None)).unwrap();
        doc
    }

    #[test]
    fn a_hybrid_bus_gets_the_loop_as_its_key_track() {
        let doc = with_bus();
        assert_eq!(doc["hybridBus"]["keyTrackId"], "aux-1");
        assert_eq!(doc["hybridBus"]["members"], json!(["no_drums", "aux-1"]));
    }

    #[test]
    fn a_nudge_is_listed_as_touched_once() {
        let mut doc = with_bus();
        apply_nudge(&mut doc, 3.0).unwrap();
        apply_nudge(&mut doc, 4.0).unwrap();
        assert_eq!(
            doc["hybridBus"]["touched"],
            json!(["/tracks/no_drums/trimDb", "/tracks/aux-1/drumLoop/nudgeMs"])
        );
    }

    #[test]
    fn clearing_removes_the_loop_and_what_the_bus_kept_of_it() {
        let mut doc = with_bus();
        doc["hybridBus"]["inserts"] = json!({ "aux-1": {}, "no_drums": {} });
        doc["hybridBus"]["room"]["sends"] = json!({ "aux-1": -18.0, "no_drums": -18.0 });
        apply_nudge(&mut doc, 3.0).unwrap();
        doc["hybridBus"]["touched"].as_array_mut().unwrap().extend([
            json!("/hybridBus/inserts/aux-1/tone/lowGainDb"),
            json!("/hybridBus/room/sends/aux-1"),
        ]);
        assert!(remove_loop(&mut doc));
        assert!(loop_index(&doc).is_none());
        let bus = &doc["hybridBus"];
        assert!(bus["keyTrackId"].is_null());
        assert_eq!(bus["members"], json!(["no_drums"]));
        assert_eq!(bus["inserts"], json!({ "no_drums": {} }));
        assert_eq!(bus["room"]["sends"], json!({ "no_drums": -18.0 }));
        assert_eq!(bus["touched"], json!(["/tracks/no_drums/trimDb"]));
        assert!(!remove_loop(&mut doc), "nothing left to remove");
    }
}
