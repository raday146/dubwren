//! `export_stems`: find the project's last prep, then have the engine write the chosen stems
//! (`export.stems`, Appendix A.3) with progress as `job://progress` of kind `export`.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};

use super::finder::exports_root;
use crate::engine::{Engine, EngineError};
use crate::prep::state::{self, PrepState};
use crate::separate::errors::{SepError, CANCELLED};
use crate::separate::progress::Throttle;
use crate::separate::queue::Queues;
use crate::separate::run::JobControl;
use crate::separate::service::{JobSink, Progress};

const EXPORT_TIMEOUT: Duration = Duration::from_secs(600);

fn failed(code: &'static str, message: impl Into<String>) -> SepError {
    SepError::new(code, message, true)
}

/// The finished `prep/<id>@<version>-<hash8>/` folder of the last prep run: the parent of any
/// prepped file the state lists.
///
/// # Errors
/// A user-facing message when nothing has been prepped yet.
pub fn prep_dir_of(project: &Path, state: &PrepState) -> Result<PathBuf, String> {
    state
        .outputs
        .iter()
        .find_map(|o| o.prepped.as_deref())
        .and_then(|file| project.join(file).parent().map(Path::to_path_buf))
        .ok_or_else(|| "Prep this project before exporting stems.".to_owned())
}

/// The engine's `settings`, with `project` (the `{project}` of the naming template) defaulting
/// to the project's folder name. The engine validates everything else.
#[must_use]
pub fn engine_settings(project_id: &str, settings: Value) -> Value {
    let mut map: Map<String, Value> = match settings {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    map.entry("project").or_insert_with(|| json!(project_id));
    Value::Object(map)
}

fn cancelled() -> SepError {
    SepError::new(CANCELLED, "Export cancelled.", true)
}

/// What is in the project's exports folder now.
fn entries(root: &Path) -> Vec<PathBuf> {
    fs::read_dir(root)
        .map(|dir| dir.flatten().map(|e| e.path()).collect())
        .unwrap_or_default()
}

/// For an engine killed mid-export: everything that appeared in `root` since this call is
/// half written (the scratch folder, or a finished one that was never reported).
fn remove_new(root: PathBuf) -> impl FnOnce() {
    let before = entries(&root);
    move || {
        for path in entries(&root).iter().filter(|p| !before.contains(p)) {
            let _ = fs::remove_dir_all(path);
        }
    }
}

/// Removes the folder a cancelled export wrote; only ever one inside the project's exports.
fn discard(project: &Path, result: &Value) {
    let root = exports_root(project);
    if let Some(dir) = result["dir"].as_str().map(Path::new) {
        if dir.parent() == Some(root.as_path()) {
            let _ = fs::remove_dir_all(dir);
        }
    }
}

fn engine_err(err: EngineError) -> SepError {
    match err {
        EngineError::Rpc { message, .. } => failed("E_EXPORT_FAILED", message),
        other => failed(
            "E_EXPORT_FAILED",
            format!("The export engine stopped: {other}."),
        ),
    }
}

/// Runs the export and reports its single outcome to `sink`.
#[allow(clippy::too_many_arguments)]
pub fn run_export_job(
    job_id: &str,
    project: &Path,
    project_id: &str,
    settings: Value,
    engine: &Engine,
    queues: &Queues,
    control: &JobControl,
    sink: &Arc<dyn JobSink>,
) {
    match execute(
        job_id, project, project_id, settings, engine, queues, control, sink,
    ) {
        Ok(result) => sink.done(job_id, &result),
        Err(err) => sink.error(job_id, &err),
    }
}

#[allow(clippy::too_many_arguments)]
fn execute(
    job_id: &str,
    project: &Path,
    project_id: &str,
    settings: Value,
    engine: &Engine,
    queues: &Queues,
    control: &JobControl,
    sink: &Arc<dyn JobSink>,
) -> Result<Value, SepError> {
    let prep = state::load(project)
        .and_then(|s| s.ok_or_else(|| "Prep this project before exporting stems.".to_owned()))
        .and_then(|s| prep_dir_of(project, &s))
        .map_err(|m| SepError::new("E_EXPORT_NOT_PREPPED", m, false))?;
    let params = json!({
        "projectDir": project,
        "prepDir": prep,
        "settings": engine_settings(project_id, settings),
    });
    let (emit_sink, id) = (Arc::clone(sink), job_id.to_owned());
    let throttle = Mutex::new(Throttle::default());
    let listener: Arc<dyn Fn(&Value) + Send + Sync> = Arc::new(move |p| {
        let Some(fraction) = p["fraction"].as_f64() else {
            return;
        };
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let pct = (fraction.clamp(0.0, 1.0) * 100.0).round() as u32;
        if throttle.lock().unwrap().admit(Instant::now(), pct) {
            emit_sink.progress(&Progress {
                job_id: id.clone(),
                kind: "export",
                phase: "writing",
                pct,
                eta_sec: None,
                project_id: None,
            });
        }
    });
    let _slot = queues
        .engine
        .acquire(control.flag())
        .ok_or_else(cancelled)?;
    let outcome = engine.call_cancellable(
        "export.stems",
        params,
        EXPORT_TIMEOUT,
        listener,
        control.flag(),
        || remove_new(exports_root(project)),
    );
    // The reply can beat the cancel: then the export is whole, and unwanted.
    if control.is_cancelled() {
        if let Ok(result) = &outcome {
            discard(project, result);
        }
        return Err(cancelled());
    }
    outcome.map_err(engine_err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::EngineConfig;
    use crate::export::finder::exports_root;
    use crate::prep::state::{AppliedPrep, OutputRef};
    use crate::separate::run::JobControl;
    use crate::testutil::Tmp;
    use std::sync::Mutex as StdMutex;
    use std::time::Duration;

    fn state(prepped: bool) -> PrepState {
        let output = |stem: &str, role: &str| OutputRef {
            stem: stem.into(),
            role: role.into(),
            raw: format!("stems/htdemucs-ab/{stem}.wav"),
            prepped: prepped.then(|| format!("stems/htdemucs-ab/prep/p@1.0.0-12345678/{stem}.wav")),
        };
        PrepState::new(
            AppliedPrep {
                preset_id: "p".into(),
                preset_version: "1.0.0".into(),
                preset_hash: "12345678".into(),
                params: json!({}),
                quality: "standard".into(),
            },
            vec![output("no_drums", "main"), output("drums", "guide")],
        )
    }

    #[test]
    fn the_prep_folder_is_where_the_prepped_files_are() {
        let dir = prep_dir_of(Path::new("/proj"), &state(true)).unwrap();
        assert_eq!(
            dir,
            Path::new("/proj/stems/htdemucs-ab/prep/p@1.0.0-12345678")
        );
    }

    #[test]
    fn a_project_that_was_not_prepped_has_no_prep_folder() {
        assert!(prep_dir_of(Path::new("/proj"), &state(false)).is_err());
    }

    #[test]
    fn the_project_name_defaults_to_the_folder_name_but_can_be_set() {
        let given = json!({ "outputs": ["a"], "format": "pcm24" });
        assert_eq!(engine_settings("night-1", given)["project"], "night-1");
        let named = json!({ "project": "Night Drive" });
        assert_eq!(engine_settings("night-1", named)["project"], "Night Drive");
        assert_eq!(
            engine_settings("night-1", Value::Null)["project"],
            "night-1"
        );
    }

    #[derive(Default)]
    struct Recording(StdMutex<Vec<String>>, Option<Arc<JobControl>>);

    impl JobSink for Recording {
        /// Cancels the job while the engine is still writing, when given its control.
        fn progress(&self, _: &Progress) {
            if let Some(control) = &self.1 {
                control.cancel();
            }
        }
        fn done(&self, job_id: &str, _: &Value) {
            self.0.lock().unwrap().push(format!("done {job_id}"));
        }
        fn error(&self, job_id: &str, e: &SepError) {
            self.0.lock().unwrap().push(format!("{} {job_id}", e.code));
        }
    }

    /// A project folder with its import record and a prep run.
    fn prepped_project() -> Tmp {
        let t = Tmp::new("export-job");
        fs::create_dir_all(t.0.join("source")).unwrap();
        fs::write(t.0.join("source/source.json"), r#"{"sha256":"abc"}"#).unwrap();
        state::save(&t.0, &state(true)).unwrap();
        t
    }

    #[test]
    fn exporting_before_any_prep_is_an_error_event_not_an_engine_call() {
        let t = Tmp::new("export-job");
        let rec = Arc::new(Recording::default());
        let sink: Arc<dyn JobSink> = rec.clone();
        // The engine only starts on its first call, which this job never makes.
        let engine = Engine::new(EngineConfig::dev());
        run_export_job(
            "exp-1",
            &t.0,
            "p",
            json!({}),
            &engine,
            &Queues::default(),
            &JobControl::default(),
            &sink,
        );
        assert_eq!(*rec.0.lock().unwrap(), ["E_EXPORT_NOT_PREPPED exp-1"]);
        assert!(!engine.is_running());
    }

    #[test]
    fn an_export_cancelled_before_its_turn_never_reaches_the_engine() {
        let t = prepped_project();
        let rec = Arc::new(Recording::default());
        let sink: Arc<dyn JobSink> = rec.clone();
        let engine = Engine::new(EngineConfig::dev());
        let control = JobControl::default();
        control.cancel();
        run_export_job(
            "exp-1",
            &t.0,
            "p",
            json!({}),
            &engine,
            &Queues::default(),
            &control,
            &sink,
        );
        assert_eq!(*rec.0.lock().unwrap(), ["E_JOB_CANCELLED exp-1"]);
        assert!(!engine.is_running());
    }

    #[test]
    fn an_export_cancelled_while_writing_leaves_no_files() {
        let t = prepped_project();
        let written = exports_root(&t.0).join("take1");
        // A fake engine: writes the export folder, reports progress, then replies.
        let script = format!(
            r#"read request; mkdir -p '{dir}'; : > '{dir}/no_drums.wav'
echo '{{"jsonrpc":"2.0","method":"progress","params":{{"id":1,"fraction":0.5}}}}'
echo '{{"jsonrpc":"2.0","id":1,"result":{{"dir":"{dir}"}}}}'
read rest"#,
            dir = written.display()
        );
        let engine = Engine::new(EngineConfig {
            program: "sh".into(),
            args: vec!["-c".into(), script],
            stop_grace: Duration::from_millis(200),
            ..EngineConfig::dev()
        });
        let control = Arc::new(JobControl::default());
        let rec = Arc::new(Recording(StdMutex::default(), Some(control.clone())));
        let sink: Arc<dyn JobSink> = rec.clone();
        run_export_job(
            "exp-1",
            &t.0,
            "p",
            json!({}),
            &engine,
            &Queues::default(),
            &control,
            &sink,
        );
        assert_eq!(*rec.0.lock().unwrap(), ["E_JOB_CANCELLED exp-1"]);
        assert!(!written.exists());
    }

    #[test]
    fn cancelling_kills_the_engine_and_leaves_no_partial_files() {
        let t = prepped_project();
        let root = exports_root(&t.0);
        fs::create_dir_all(root.join("earlier")).unwrap();
        let scratch = root.join(".tmp-1-take");
        // A fake engine that is half way through writing and never answers, with a child of its
        // own (as `uv run` -> python) that would write one more file if it survived.
        let script = format!(
            r#"read request; mkdir -p '{dir}'; : > '{dir}/no_drums.wav'
(sleep 1; : > '{dir}/late.wav') &
sleep 30"#,
            dir = scratch.display()
        );
        let engine = Engine::new(EngineConfig {
            program: "sh".into(),
            args: vec!["-c".into(), script],
            ..EngineConfig::dev()
        });
        let control = Arc::new(JobControl::default());
        let canceller = {
            let (control, partial) = (Arc::clone(&control), scratch.join("no_drums.wav"));
            std::thread::spawn(move || {
                while !partial.is_file() {
                    std::thread::sleep(Duration::from_millis(10));
                }
                control.cancel();
            })
        };
        let rec = Arc::new(Recording::default());
        let sink: Arc<dyn JobSink> = rec.clone();
        let started = Instant::now();
        run_export_job(
            "exp-1",
            &t.0,
            "p",
            json!({}),
            &engine,
            &Queues::default(),
            &control,
            &sink,
        );
        canceller.join().unwrap();

        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(*rec.0.lock().unwrap(), ["E_JOB_CANCELLED exp-1"]);
        assert!(!engine.is_running());
        std::thread::sleep(Duration::from_millis(1500));
        let left: Vec<_> = fs::read_dir(&root)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(left, ["earlier"]);
    }
}
