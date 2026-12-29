//! `prep_run`: plan -> separation (only if the plan says so) -> derive -> apply, as one job with
//! weighted progress (SPEC §4.8.2). Core orchestrates; the engine does the derive and apply, and
//! Demucs runs only in the first stage, and only when `prep.plan` found no stems to reuse
//! (ADR 0013): changing a Prep Preset or a knob never gets that far.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::state::{self, AppliedPrep, OutputRef, PrepState};
use super::tracks;
use super::weights::Weights;
use crate::engine::{Engine, EngineError};
use crate::separate::errors::{cancelled, SepError};
use crate::separate::plan::{Advanced, Request};
use crate::separate::progress::Throttle;
use crate::separate::queue::Queues;
use crate::separate::run::JobControl;
use crate::separate::service::{execute, EnvSpec, JobSink, Progress};
use crate::separate::store;
use crate::splitter;

const PLAN_TIMEOUT: Duration = Duration::from_secs(30);
const DERIVE_TIMEOUT: Duration = Duration::from_secs(300);
const APPLY_TIMEOUT: Duration = Duration::from_secs(600);
const PROGRESS_POLL: Duration = Duration::from_millis(50);

/// `prep_run`'s and `prep_plan`'s payload (Appendix A.1).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepRequest {
    pub preset_id: String,
    #[serde(default)]
    pub params: Map<String, Value>,
    pub quality: String,
    /// Speed controls from the Advanced drawer, or set by the low-memory retry.
    pub advanced: Option<Advanced>,
}

/// What a job needs besides the project: the engine, the job slots and the bound Demucs env
/// (`None` when none is set up; fine as long as the stems can be reused).
pub struct Context<'a> {
    pub engine: &'a Engine,
    pub queues: &'a Queues,
    pub env: Option<&'a EnvSpec>,
}

fn failed(message: impl Into<String>) -> SepError {
    SepError::new("E_PREP_FAILED", message, true)
}

fn engine_err(err: EngineError) -> SepError {
    match err {
        EngineError::Rpc { message, .. } => failed(message),
        other => failed(format!("The prep engine stopped: {other}.")),
    }
}

/// The built-in Prep Presets (`prep_list_presets`).
///
/// # Errors
/// A user-facing message when the engine cannot be reached.
pub fn list_presets(engine: &Engine) -> Result<Vec<Value>, String> {
    let result = engine
        .call("prep.listPresets", json!({}))
        .map_err(|e| engine_err(e).message)?;
    serde_json::from_value(result).map_err(|e| format!("The engine's preset list is damaged: {e}"))
}

/// `prep_plan`: the preset (with its id looked up) and the engine's `PrepPlan` for it.
///
/// # Errors
/// An unknown preset, or the engine's own message (bad knob value, bad quality, ...).
pub fn plan_for(
    engine: &Engine,
    project: &Path,
    request: &PrepRequest,
) -> Result<(Value, Value), SepError> {
    let preset = list_presets(engine)
        .map_err(failed)?
        .into_iter()
        .find(|p| p["id"] == request.preset_id)
        .ok_or_else(|| failed(format!("Unknown Prep Preset `{}`.", request.preset_id)))?;
    let params = json!({
        "projectDir": project,
        "preset": preset,
        "params": request.params,
        "quality": request.quality,
        "models": splitter::active().qualities(),
        // Only the controls that change the stems decide whether they can be reused (§4.3).
        "advanced": request.advanced.as_ref().map(|a| {
            json!({ "overlap": a.overlap, "shifts": a.shifts })
        }),
    });
    let plan = engine
        .call_with_timeout("prep.plan", params, PLAN_TIMEOUT)
        .map_err(engine_err)?;
    Ok((preset, plan))
}

/// Maps the separation's own 0..=100 into its share of the combined bar.
struct SeparationSink<'a> {
    inner: &'a dyn JobSink,
    weights: Weights,
}

impl JobSink for SeparationSink<'_> {
    fn progress(&self, e: &Progress) {
        #[allow(clippy::cast_precision_loss)]
        let pct = self.weights.separation_pct(e.pct as f32 / 100.0);
        self.inner.progress(&Progress {
            job_id: e.job_id.clone(),
            kind: "prep",
            phase: e.phase,
            pct,
            eta_sec: e.eta_sec,
            project_id: e.project_id.clone(),
        });
    }
    fn done(&self, _: &str, _: &Value) {}
    fn error(&self, _: &str, _: &SepError) {}
}

/// Runs the job and reports its single outcome to `sink`.
pub fn run_prep_job(
    job_id: &str,
    project: &Path,
    request: &PrepRequest,
    ctx: &Context<'_>,
    control: &JobControl,
    sink: &dyn JobSink,
) {
    match execute_prep(job_id, project, request, ctx, control, sink) {
        Ok(result) => sink.done(job_id, &result),
        Err(err) => sink.error(job_id, &err),
    }
}

fn execute_prep(
    job_id: &str,
    project: &Path,
    request: &PrepRequest,
    ctx: &Context<'_>,
    control: &JobControl,
    sink: &dyn JobSink,
) -> Result<Value, SepError> {
    let report = |phase: &'static str, pct: u32| {
        sink.progress(&Progress {
            job_id: job_id.to_owned(),
            kind: "prep",
            phase,
            pct,
            eta_sec: None,
            project_id: None,
        });
    };
    report("planning", 0);
    // A document that cannot be written must stop the run before the work, not after it.
    state::load(project).map_err(failed)?;
    let (preset, plan) = plan_for(ctx.engine, project, request)?;
    let reuse = plan["separation"]["action"] == "reuse";
    let derives = derive_list(&plan);
    let weights = Weights::new(!reuse, !derives.is_empty());

    let stems_dir = if reuse {
        PathBuf::from(plan["separation"]["stemsDir"].as_str().unwrap_or_default())
    } else {
        separate(job_id, project, request, &plan, ctx, control, sink, weights)?
    };
    let relative = |p: &Path| -> Result<String, SepError> {
        p.strip_prefix(project)
            .map(|r| r.to_string_lossy().into_owned())
            .map_err(|_| failed("The stems are outside the project."))
    };
    let mut state = PrepState::new(
        applied(&preset, &plan, request),
        output_refs(&preset, &derives, &relative(&stems_dir)?),
    );
    stage(ctx, project, job_id, "separation", &state, sink)?;
    check(control)?;

    if !derives.is_empty() {
        report("deriving", weights.derive_pct(0.0));
        derive(ctx, project, &stems_dir, &derives)?;
        report("deriving", weights.derive_pct(1.0));
        stage(ctx, project, job_id, "derive", &state, sink)?;
        check(control)?;
    }

    report("prepping", weights.prep_pct(0.0));
    let outcome = apply(ctx, request, &preset, &stems_dir, &weights, job_id, sink)?;
    attach_prepped(&mut state, &outcome["files"], project);
    state.applied.preset_hash = outcome["presetHash"].as_str().unwrap_or_default().into();
    state::save(project, &state).map_err(failed)?;
    report("prepping", weights.prep_pct(1.0));
    let rows = stage(ctx, project, job_id, "prep", &state, sink)?;
    Ok(json!({
        "stemsDir": stems_dir,
        "presetHash": outcome["presetHash"],
        "linkedGainDb": outcome["linkedGainDb"],
        "cached": outcome["cached"],
        "tracks": rows,
    }))
}

fn check(control: &JobControl) -> Result<(), SepError> {
    if control.is_cancelled() {
        Err(cancelled())
    } else {
        Ok(())
    }
}

#[allow(clippy::too_many_arguments)]
fn separate(
    job_id: &str,
    project: &Path,
    request: &PrepRequest,
    plan: &Value,
    ctx: &Context<'_>,
    control: &JobControl,
    sink: &dyn JobSink,
    weights: Weights,
) -> Result<PathBuf, SepError> {
    // No env means the app has lost its ffmpeg: the same damage, the same sentence.
    let env = ctx.env.ok_or_else(crate::separate::service::damaged)?;
    let separation = &plan["separation"];
    let demucs = Request {
        stem_count: separation["stemCount"]
            .as_u64()
            .and_then(|n| u8::try_from(n).ok())
            .unwrap_or(4),
        model: separation["model"].as_str().map(str::to_owned),
        advanced: request.advanced.clone(),
    };
    let scaled = SeparationSink {
        inner: sink,
        weights,
    };
    let result = execute(
        job_id,
        project,
        &demucs,
        env,
        &ctx.queues.separation,
        control,
        &scaled,
    )?;
    Ok(PathBuf::from(
        result["stemsDir"].as_str().unwrap_or_default(),
    ))
}

/// `[{name, method}]` of the derived stems this preset needs.
fn derive_list(plan: &Value) -> Vec<Value> {
    plan["derive"].as_array().map_or_else(Vec::new, |list| {
        list.iter()
            .map(|d| json!({ "name": d["name"], "method": d["method"] }))
            .collect()
    })
}

fn applied(preset: &Value, plan: &Value, request: &PrepRequest) -> AppliedPrep {
    let text = |v: &Value| v.as_str().unwrap_or_default().to_owned();
    AppliedPrep {
        preset_id: text(&preset["id"]),
        preset_version: text(&preset["version"]),
        preset_hash: text(&plan["presetHash"]),
        params: Value::Object(request.params.clone()),
        quality: request.quality.clone(),
    }
}

/// Each output of the preset with its raw file: the derived stem for a derived output, else the
/// separated stem. `stems` is the stems folder relative to the project.
fn output_refs(preset: &Value, derives: &[Value], stems: &str) -> Vec<OutputRef> {
    let derived = |stem: &str| derives.iter().find(|d| d["name"] == stem);
    preset["outputs"]
        .as_array()
        .map_or_else(Vec::new, |outputs| {
            outputs
                .iter()
                .map(|o| {
                    let stem = o["stem"].as_str().unwrap_or_default();
                    let raw = match derived(stem) {
                        Some(d) => format!(
                            "{stems}/derived/{stem}.{}.wav",
                            d["method"].as_str().unwrap_or_default()
                        ),
                        None => format!("{stems}/{stem}.wav"),
                    };
                    OutputRef {
                        stem: stem.to_owned(),
                        role: o["role"].as_str().unwrap_or("main").to_owned(),
                        raw,
                        prepped: None,
                    }
                })
                .collect()
        })
}

/// `prep.apply` names a main `<stem>.wav` and a guide `<stem>.guide.wav` (§4.8.3).
fn attach_prepped(state: &mut PrepState, files: &Value, project: &Path) {
    let files: Vec<&str> = files
        .as_array()
        .map_or_else(Vec::new, |l| l.iter().filter_map(Value::as_str).collect());
    for output in &mut state.outputs {
        let name = if output.role == "guide" {
            format!("{}.guide.wav", output.stem)
        } else {
            format!("{}.wav", output.stem)
        };
        output.prepped = files
            .iter()
            .find(|f| Path::new(f).file_name().is_some_and(|n| *n == *name))
            .and_then(|f| Path::new(f).strip_prefix(project).ok())
            .map(|r| r.to_string_lossy().into_owned());
    }
}

/// Builds the rows for the stage that just finished and tells the UI.
fn stage(
    ctx: &Context<'_>,
    project: &Path,
    job_id: &str,
    name: &str,
    state: &PrepState,
    sink: &dyn JobSink,
) -> Result<Value, SepError> {
    let rows = ctx
        .queues
        .engine
        .run(|| tracks::rows(ctx.engine, project, state))
        .map_err(failed)?;
    let rows = serde_json::to_value(rows).map_err(|e| failed(e.to_string()))?;
    sink.stems(job_id, name, &rows);
    Ok(rows)
}

fn derive(
    ctx: &Context<'_>,
    project: &Path,
    stems_dir: &Path,
    derives: &[Value],
) -> Result<(), SepError> {
    let params = json!({
        "stemsDir": stems_dir,
        "conformedWav": store::conformed_source(project),
        "derive": derives,
    });
    ctx.queues
        .engine
        .run(|| {
            ctx.engine
                .call_with_timeout("prep.derive", params, DERIVE_TIMEOUT)
        })
        .map_err(engine_err)
        .map(|_| ())
}

/// `prep.apply` with its progress notifications turned into `job://progress` for the prep share.
fn apply(
    ctx: &Context<'_>,
    request: &PrepRequest,
    preset: &Value,
    stems_dir: &Path,
    weights: &Weights,
    job_id: &str,
    sink: &dyn JobSink,
) -> Result<Value, SepError> {
    let params = json!({
        "preset": preset,
        "params": request.params,
        "stemsDir": stems_dir,
        "outDir": stems_dir.join("prep"),
    });
    let (tx, rx) = std::sync::mpsc::channel::<f32>();
    let tx = Mutex::new(tx);
    #[allow(clippy::cast_possible_truncation)]
    let listener: Arc<dyn Fn(&Value) + Send + Sync> = Arc::new(move |p| {
        if let Some(f) = p["fraction"].as_f64() {
            let _ = tx.lock().unwrap().send(f as f32);
        }
    });
    ctx.queues.engine.run(|| {
        thread::scope(|scope| {
            let call = scope.spawn(|| {
                ctx.engine
                    .call_with_progress("prep.apply", params, APPLY_TIMEOUT, listener)
            });
            let mut throttle = Throttle::default();
            while !call.is_finished() {
                if let Ok(fraction) = rx.recv_timeout(PROGRESS_POLL) {
                    let pct = weights.prep_pct(fraction);
                    if throttle.admit(Instant::now(), pct) {
                        sink.progress(&Progress {
                            job_id: job_id.to_owned(),
                            kind: "prep",
                            phase: "prepping",
                            pct,
                            eta_sec: None,
                            project_id: None,
                        });
                    }
                }
            }
            call.join()
                .unwrap_or(Err(EngineError::Crashed))
                .map_err(engine_err)
        })
    })
}
