//! One separation job, start to finish (§4.3): plan -> cache check -> wait for the single
//! separation slot -> the splitter in a scratch folder -> verify -> atomic move into `stems/`.

use std::collections::HashMap;
use std::fs;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde::Serialize;
use serde_json::{json, Value};

use super::errors::{cancelled, SepError};
use super::plan::{Plan, Request};
use super::progress::Throttle;
use super::queue::Slots;
use super::run::{isolation_env, run, JobControl, Outcome, RunSpec};
use super::store::{self, SeparationRecord};
use super::wav;
use crate::splitter::Splitter;

/// The splitting engine inside the app and the sidecars, as a job needs them.
#[derive(Debug, Clone)]
pub struct EnvSpec {
    /// The adapter this engine runs.
    pub splitter: &'static dyn Splitter,
    pub python: PathBuf,
    pub demucs_version: String,
    /// `"mps"` or `"cpu"`.
    pub device: String,
    /// The engine's folder in the app, with its weights and `files.json`; `None` for a test's
    /// stand-in, which has nothing to check.
    pub bundle: Option<PathBuf>,
    pub ffmpeg: PathBuf,
    pub ffprobe: Option<PathBuf>,
}

impl EnvSpec {
    /// The engine in `bundle`. Looks at nothing: a damaged one is reported by the split.
    #[must_use]
    pub fn bundled(
        splitter: &'static dyn Splitter,
        bundle: PathBuf,
        ffmpeg: PathBuf,
        ffprobe: Option<PathBuf>,
    ) -> Self {
        Self {
            splitter,
            python: bundle.join(splitter.interpreter()),
            demucs_version: splitter.version().to_owned(),
            // ponytail: every Apple Silicon Mac has MPS; a VM without it says "mps" in
            // separation.json while Demucs falls back to the CPU by itself.
            device: if cfg!(target_arch = "aarch64") {
                "mps".into()
            } else {
                "cpu".into()
            },
            bundle: Some(bundle),
            ffmpeg,
            ffprobe,
        }
    }
}

/// `job://progress` (Appendix A.2).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub job_id: String,
    pub kind: &'static str,
    pub phase: &'static str,
    pub pct: u32,
    pub eta_sec: Option<u64>,
    /// The song a batch export is at.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
}

/// Where a job reports to; the Tauri implementation emits `job://*` events.
pub trait JobSink: Send + Sync {
    fn progress(&self, event: &Progress);
    fn done(&self, job_id: &str, result: &Value);
    fn error(&self, job_id: &str, error: &SepError);
    /// A prep job's stem rows after each stage finishes (`job://stems`), so stems can be played
    /// as soon as they exist. Separation-only jobs never call it.
    fn stems(&self, _job_id: &str, _stage: &str, _tracks: &Value) {}
}

struct Registered {
    control: Arc<JobControl>,
    /// As in `job://progress`.
    kind: &'static str,
    projects: Vec<String>,
}

/// The queued and running jobs: their cancel handles, and the projects they work on.
#[derive(Default)]
pub struct Registry {
    next: AtomicU64,
    jobs: Mutex<HashMap<String, Registered>>,
}

impl Registry {
    /// `projects` are the ids of all the projects that the job reads or writes.
    pub fn register(&self, kind: &'static str, projects: &[String]) -> (String, Arc<JobControl>) {
        let id = format!("sep-{}", self.next.fetch_add(1, Ordering::SeqCst) + 1);
        let control = Arc::new(JobControl::default());
        let job = Registered {
            control: control.clone(),
            kind,
            projects: projects.to_vec(),
        };
        self.jobs.lock().unwrap().insert(id.clone(), job);
        (id, control)
    }

    pub fn finish(&self, job_id: &str) {
        self.jobs.lock().unwrap().remove(job_id);
    }

    /// `false` when no such job is queued or running.
    pub fn cancel(&self, job_id: &str) -> bool {
        let jobs = self.jobs.lock().unwrap();
        let control = jobs.get(job_id).map(|job| job.control.clone());
        drop(jobs);
        control.inspect(|c| c.cancel()).is_some()
    }

    /// Runs `action` unless a job has the project, and lets none start meanwhile.
    ///
    /// # Errors
    /// The kind of the job that has it; an export comes first.
    pub fn if_idle<T>(
        &self,
        project_id: &str,
        action: impl FnOnce() -> T,
    ) -> Result<T, &'static str> {
        let jobs = self.jobs.lock().unwrap();
        let kinds = jobs
            .values()
            .filter(|job| job.projects.iter().any(|id| id == project_id))
            .map(|job| job.kind);
        match kinds.max_by_key(|kind| *kind == "export") {
            Some(kind) => Err(kind),
            None => Ok(action()),
        }
    }
}

/// Removes the scratch folder however the job ends (success, error, cancel, panic).
struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn io_err(what: &str, e: &std::io::Error) -> SepError {
    SepError::new("E_SEP_IO", format!("{what}: {e}"), true)
}

/// Runs the job and reports its single outcome to `sink`.
pub fn run_job(
    job_id: &str,
    project: &Path,
    request: &Request,
    env: &EnvSpec,
    slots: &Slots,
    control: &JobControl,
    sink: &dyn JobSink,
) {
    match execute(job_id, project, request, env, slots, control, sink) {
        Ok(result) => sink.done(job_id, &result),
        Err(err) => sink.error(job_id, &err),
    }
}

/// The job without its final report: progress goes to `sink`, the outcome is returned. A prep
/// job (`crate::prep`) runs this as its separation stage.
///
/// # Errors
/// What went wrong, already worded for the user (`E_SEP_*`).
pub fn execute(
    job_id: &str,
    project: &Path,
    request: &Request,
    env: &EnvSpec,
    slots: &Slots,
    control: &JobControl,
    sink: &dyn JobSink,
) -> Result<Value, SepError> {
    let phase = |phase: &'static str, pct: u32| {
        sink.progress(&Progress {
            job_id: job_id.to_owned(),
            kind: "separate",
            phase,
            pct,
            eta_sec: None,
            project_id: None,
        });
    };
    let splitter = env.splitter;
    let plan = splitter
        .plan(request, env.device == "cpu")
        .map_err(|m| SepError::new("E_SEP_BAD_REQUEST", m, false))?;
    let sha = store::original_sha256(project).ok_or_else(|| {
        SepError::new(
            "E_SEP_NO_SOURCE",
            "This project has no imported source.",
            false,
        )
    })?;
    let source = store::conformed_source(project);
    let source_frames = wav::frame_count(&source).map_err(|_| {
        SepError::new(
            "E_SEP_NO_SOURCE",
            "This project has no imported source.",
            false,
        )
    })?;
    let key = plan.stems_key(&sha, &env.demucs_version);
    let folder = plan.folder_name();

    if let Some(dir) = store::cached(project, &folder, &key, plan.stems) {
        phase("cached", 100);
        return Ok(result(&dir, &plan, &key, true, 0.0));
    }

    phase("queued", 0);
    let _permit = slots.acquire(control.flag()).ok_or_else(cancelled)?;
    check_engine(env, &plan.model)?;
    store::sweep_orphans(project);
    let scratch = Scratch(store::tmp_dir(project, job_id));
    let out = scratch.0.join("out");
    fs::create_dir_all(&out).map_err(|e| io_err("Could not make a scratch folder", &e))?;
    let bin = scratch.0.join("bin");
    link_sidecars(&bin, env).map_err(|e| io_err("Could not prepare ffmpeg", &e))?;

    phase("separating", 0);
    let started = Instant::now();
    let models = env.bundle.as_ref().map(|b| b.join("models"));
    let mut vars = isolation_env(splitter, &bin, models.as_deref());
    vars.extend(splitter.split_env_vars());
    let spec = RunSpec {
        python: env.python.clone(),
        args: splitter.split_args(&plan, &out, &source),
        env: vars,
        expected_bars: plan.expected_bars,
        splitter,
    };
    let mut throttle = Throttle::default();
    let mut on_fraction = |fraction: f32| {
        let pct = percent(fraction);
        if throttle.admit(Instant::now(), pct) {
            sink.progress(&Progress {
                job_id: job_id.to_owned(),
                kind: "separate",
                phase: "separating",
                pct,
                eta_sec: eta_secs(started.elapsed().as_secs_f32(), fraction),
                project_id: None,
            });
        }
    };
    match run(&spec, control, &mut on_fraction) {
        Outcome::Finished => {}
        Outcome::Cancelled => return Err(cancelled()),
        // An engine that cannot even start is a damaged one.
        Outcome::Failed(err) if err.code == "E_SEP_SPAWN" && env.bundle.is_some() => {
            return Err(damaged());
        }
        Outcome::Failed(err) => return Err(err),
    }

    phase("verifying", 100);
    let finished = splitter.output_dir(&out, &plan.model);
    store::verify(&finished, plan.stems, source_frames)
        .map_err(|m| SepError::new("E_SEP_OUTPUT", m, true))?;
    let elapsed = started.elapsed().as_secs_f64();
    let record = SeparationRecord {
        key: key.clone(),
        model: plan.model.clone(),
        demucs_version: env.demucs_version.clone(),
        flags: plan.flags.clone(),
        device: if plan.cpu {
            "cpu".into()
        } else {
            env.device.clone()
        },
        stems: plan.stems.iter().map(|s| (*s).to_owned()).collect(),
        duration_sec: f64::from(u32::try_from(source_frames).unwrap_or(u32::MAX)) / 44_100.0,
        elapsed_sec: elapsed,
    };
    store::write_record(&finished, &record)
        .map_err(|e| io_err("Could not write separation.json", &e))?;
    if control.is_cancelled() {
        return Err(cancelled());
    }
    let dir = store::commit(project, &finished, &folder)
        .map_err(|e| io_err("Could not move the stems into place", &e))?;
    Ok(result(&dir, &plan, &key, false, elapsed))
}

pub(crate) fn damaged() -> SepError {
    let app = crate::APP_NAME;
    SepError::new(
        "E_SEP_DAMAGED",
        format!(
            "The separation engine inside {app} is damaged. Download {app} again and replace \
             the app. Your songs are not affected."
        ),
        false,
    )
}

/// Every file of the engine is there at its size (a binary has none: signing changes it), and the
/// model's weights have their SHA-256.
/// Before every split: a Demucs that cannot load its weights would try to download them.
fn check_engine(env: &EnvSpec, model: &str) -> Result<(), SepError> {
    let Some(bundle) = &env.bundle else {
        return Ok(());
    };
    let sizes: HashMap<String, Option<u64>> = fs::read(bundle.join("files.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .ok_or_else(damaged)?;
    let whole = sizes.iter().all(|(path, size)| {
        fs::metadata(bundle.join(path)).is_ok_and(|m| size.is_none_or(|size| m.len() == size))
    });
    let weights = env.splitter.weights(model);
    if !whole || weights.is_empty() || !hashes_match(bundle, &weights) {
        return Err(damaged());
    }
    Ok(())
}

/// macOS's own `shasum`, so that the app needs no hashing library.
fn hashes_match(root: &Path, files: &[(String, String)]) -> bool {
    let Ok(out) = Command::new("/usr/bin/shasum")
        .args(["-a", "256"])
        .args(files.iter().map(|(path, _)| path))
        .current_dir(root)
        .env_clear()
        .output()
    else {
        return false;
    };
    let printed = String::from_utf8_lossy(&out.stdout);
    out.status.success()
        && printed
            .lines()
            .filter_map(|line| line.split_whitespace().next())
            .eq(files.iter().map(|(_, sha)| sha.as_str()))
}

fn result(dir: &Path, plan: &Plan, key: &str, cached: bool, elapsed_sec: f64) -> Value {
    json!({
        "stemsDir": dir,
        "stems": plan.stems,
        "model": plan.model,
        "key": key,
        "cached": cached,
        "elapsedSec": elapsed_sec,
    })
}

/// `<scratch>/bin/ffmpeg` and `ffprobe`: the sidecars are named `ffmpeg-<triple>` in dev, but
/// Demucs looks for plain `ffmpeg` on `PATH`.
fn link_sidecars(bin: &Path, env: &EnvSpec) -> std::io::Result<()> {
    fs::create_dir_all(bin)?;
    symlink(&env.ffmpeg, bin.join("ffmpeg"))?;
    if let Some(ffprobe) = &env.ffprobe {
        symlink(ffprobe, bin.join("ffprobe"))?;
    }
    Ok(())
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn percent(fraction: f32) -> u32 {
    (fraction * 100.0).round().clamp(0.0, 100.0) as u32
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn eta_secs(elapsed: f32, fraction: f32) -> Option<u64> {
    (fraction >= 0.02).then_some((elapsed * (1.0 - fraction) / fraction) as u64)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicBool;
    use std::thread;
    use std::time::Duration;

    use super::*;
    use crate::separate::plan::Advanced;
    use crate::separate::run::tests::fake_python;
    use crate::testutil::Tmp;

    #[derive(Default)]
    struct Collect(Mutex<Vec<String>>);

    impl Collect {
        fn events(&self) -> Vec<String> {
            self.0.lock().unwrap().clone()
        }
        fn last(&self) -> String {
            self.events().last().cloned().unwrap_or_default()
        }
    }

    impl JobSink for Collect {
        fn progress(&self, e: &Progress) {
            self.0
                .lock()
                .unwrap()
                .push(format!("progress {} {}", e.phase, e.pct));
        }
        fn done(&self, _: &str, result: &Value) {
            self.0
                .lock()
                .unwrap()
                .push(format!("done cached={}", result["cached"]));
        }
        fn error(&self, _: &str, e: &SepError) {
            self.0.lock().unwrap().push(format!("error {}", e.code));
        }
    }

    const SOURCE_FRAMES: u32 = 4410;
    const COPY_STEMS: &str =
        "mkdir -p \"$out/$model\"; for s in drums bass vocals other; do cp \"$last\" \"$out/$model/$s.wav\"; done";

    struct Fixture {
        t: Tmp,
        project: PathBuf,
        env: EnvSpec,
    }

    fn fixture(body: &str) -> Fixture {
        let t = Tmp::new("svc");
        let project = t.0.join("proj");
        fs::create_dir_all(project.join("source")).unwrap();
        wav::write_test_wav(
            &project.join("source/source.44k1.wav"),
            SOURCE_FRAMES,
            44_100,
        );
        fs::write(project.join("source/source.json"), r#"{"sha256":"abc123"}"#).unwrap();
        let python = fake_python(&t.0, body);
        let env = EnvSpec {
            splitter: crate::splitter::active(),
            python,
            demucs_version: "4.1.0".into(),
            device: "mps".into(),
            bundle: None,
            ffmpeg: PathBuf::from("/usr/bin/true"),
            ffprobe: None,
        };
        Fixture { t, project, env }
    }

    fn four() -> Request {
        Request {
            stem_count: 4,
            model: None,
            advanced: None,
        }
    }

    fn go(f: &Fixture, req: &Request, slots: &Slots, control: &JobControl) -> Collect {
        let sink = Collect::default();
        run_job("j1", &f.project, req, &f.env, slots, control, &sink);
        sink
    }

    fn leftovers(project: &Path) -> Vec<String> {
        fs::read_dir(project.join("stems"))
            .map(|d| {
                d.flatten()
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default()
    }

    #[test]
    fn separates_verifies_and_places_the_stems_atomically() {
        let f = fixture(&format!("printf '  0%%|x\\r100%%|x\\n' >&2\n{COPY_STEMS}"));
        let sink = go(&f, &four(), &Slots::new(1), &JobControl::default());
        assert_eq!(sink.last(), "done cached=false", "{:?}", sink.events());
        let names = leftovers(&f.project);
        assert_eq!(names.len(), 1, "no temp folder left: {names:?}");
        assert!(names[0].starts_with("htdemucs-"));
        let dir = f.project.join("stems").join(&names[0]);
        for stem in ["drums", "bass", "vocals", "other"] {
            assert!(dir.join(format!("{stem}.wav")).is_file());
        }
        let record: Value =
            serde_json::from_slice(&fs::read(dir.join("separation.json")).unwrap()).unwrap();
        assert_eq!(record["model"], "htdemucs");
        assert!(record["key"]
            .as_str()
            .unwrap()
            .starts_with("abc123|htdemucs|4.1.0|"));
        assert!(sink.events().contains(&"progress verifying 100".to_owned()));
    }

    #[test]
    fn a_repeat_separation_is_a_cache_hit_and_never_starts_demucs() {
        let runs = Tmp::new("runs");
        let counter = runs.0.join("count");
        let f = fixture(&format!("echo x >> {}\n{COPY_STEMS}", counter.display()));
        let slots = Slots::new(1);
        go(&f, &four(), &slots, &JobControl::default());
        let started = Instant::now();
        let again = go(&f, &four(), &slots, &JobControl::default());
        assert_eq!(again.last(), "done cached=true");
        assert!(started.elapsed() < Duration::from_millis(500));
        assert_eq!(fs::read_to_string(&counter).unwrap().lines().count(), 1);
    }

    #[test]
    fn changed_flags_or_demucs_version_are_not_a_cache_hit() {
        let runs = Tmp::new("runs");
        let counter = runs.0.join("count");
        let mut f = fixture(&format!("echo x >> {}\n{COPY_STEMS}", counter.display()));
        let slots = Slots::new(1);
        go(&f, &four(), &slots, &JobControl::default());
        let shifted = Request {
            advanced: Some(Advanced {
                shifts: Some(2),
                ..Advanced::default()
            }),
            ..four()
        };
        assert_eq!(
            go(&f, &shifted, &slots, &JobControl::default()).last(),
            "done cached=false"
        );
        f.env.demucs_version = "4.1.1".into();
        assert_eq!(
            go(&f, &four(), &slots, &JobControl::default()).last(),
            "done cached=false"
        );
        assert_eq!(fs::read_to_string(&counter).unwrap().lines().count(), 3);
    }

    #[test]
    fn a_stem_of_the_wrong_length_fails_and_places_nothing() {
        let f = fixture(&format!(
            "{COPY_STEMS}; head -c 1000 \"$last\" > \"$out/$model/bass.wav\""
        ));
        let sink = go(&f, &four(), &Slots::new(1), &JobControl::default());
        assert_eq!(sink.last(), "error E_SEP_OUTPUT");
        assert!(
            leftovers(&f.project).is_empty(),
            "{:?}",
            leftovers(&f.project)
        );
    }

    #[test]
    fn a_missing_stem_fails_and_places_nothing() {
        let f = fixture(&format!("{COPY_STEMS}; rm \"$out/$model/vocals.wav\""));
        assert_eq!(
            go(&f, &four(), &Slots::new(1), &JobControl::default()).last(),
            "error E_SEP_OUTPUT"
        );
        assert!(leftovers(&f.project).is_empty());
    }

    #[test]
    fn oom_is_reported_as_oom_and_leaves_no_temp_files() {
        let f = fixture("echo 'MPS backend out of memory' >&2; mkdir -p \"$out/$model\"; exit 1");
        assert_eq!(
            go(&f, &four(), &Slots::new(1), &JobControl::default()).last(),
            "error E_SEP_OOM"
        );
        assert!(leftovers(&f.project).is_empty());
    }

    #[test]
    fn bad_requests_and_missing_sources_fail_before_anything_runs() {
        let f = fixture(COPY_STEMS);
        let bad = Request {
            stem_count: 5,
            ..four()
        };
        assert_eq!(
            go(&f, &bad, &Slots::new(1), &JobControl::default()).last(),
            "error E_SEP_BAD_REQUEST"
        );
        fs::remove_file(f.project.join("source/source.json")).unwrap();
        assert_eq!(
            go(&f, &four(), &Slots::new(1), &JobControl::default()).last(),
            "error E_SEP_NO_SOURCE"
        );
    }

    #[test]
    fn cancel_mid_run_stops_fast_and_leaves_no_temp_files() {
        let f = fixture("mkdir -p \"$out/$model\"; printf '  5%%|x\\r' >&2; sleep 60 & wait");
        let control = Arc::new(JobControl::default());
        let c2 = control.clone();
        let canceller = thread::spawn(move || {
            thread::sleep(Duration::from_millis(400));
            c2.cancel();
            Instant::now()
        });
        let sink = go(&f, &four(), &Slots::new(1), &control);
        let took = Instant::now().duration_since(canceller.join().unwrap());
        assert_eq!(sink.last(), "error E_JOB_CANCELLED", "{:?}", sink.events());
        assert!(took < Duration::from_secs(3), "{took:?}");
        assert!(leftovers(&f.project).is_empty());
    }

    #[test]
    fn a_job_cancelled_while_queued_never_starts() {
        let f = fixture(COPY_STEMS);
        let slots = Slots::new(1);
        let hold = slots.acquire(&AtomicBool::new(false)).unwrap();
        let control = JobControl::default();
        control.cancel();
        assert_eq!(
            go(&f, &four(), &slots, &control).last(),
            "error E_JOB_CANCELLED"
        );
        drop(hold);
        assert!(leftovers(&f.project).is_empty());
    }

    #[test]
    fn only_one_separation_runs_at_a_time() {
        let log = Tmp::new("log");
        let file = log.0.join("log");
        let f = fixture(&format!(
            "echo start >> {0}; sleep 0.3; echo end >> {0}\n{COPY_STEMS}",
            file.display()
        ));
        let f = Arc::new(f);
        let slots = Arc::new(Slots::new(1));
        let handles: Vec<_> = (0..2)
            .map(|i| {
                let (f, slots) = (f.clone(), slots.clone());
                thread::spawn(move || {
                    let req = Request {
                        advanced: Some(Advanced {
                            shifts: Some(i + 1),
                            ..Advanced::default()
                        }),
                        ..four()
                    };
                    let sink = Collect::default();
                    run_job(
                        &format!("j{i}"),
                        &f.project,
                        &req,
                        &f.env,
                        &slots,
                        &JobControl::default(),
                        &sink,
                    );
                    sink.last()
                })
            })
            .collect();
        for h in handles {
            assert_eq!(h.join().unwrap(), "done cached=false");
        }
        let lines: Vec<String> = fs::read_to_string(file)
            .unwrap()
            .lines()
            .map(String::from)
            .collect();
        assert_eq!(lines, ["start", "end", "start", "end"]);
        let _ = &f.t;
    }

    #[test]
    fn progress_events_are_throttled_to_10_hz() {
        let lines: String = (0..100).map(|i| format!("{i:3}%|x\\r")).collect();
        let f = fixture(&format!("printf '{lines}' >&2\n{COPY_STEMS}"));
        let sink = go(&f, &four(), &Slots::new(1), &JobControl::default());
        let separating = sink
            .events()
            .iter()
            .filter(|e| e.starts_with("progress separating"))
            .count();
        // 100 lines arrive in a few ms: the first passes, the rest wait out the 100 ms window.
        assert!(separating <= 5, "{separating} events: {:?}", sink.events());
    }

    #[test]
    fn registry_cancels_by_job_id() {
        let reg = Registry::default();
        let (id, control) = reg.register("separate", &["a".into()]);
        assert!(reg.cancel(&id) && control.is_cancelled());
        reg.finish(&id);
        assert!(!reg.cancel(&id));
    }

    #[test]
    fn a_project_is_idle_only_while_no_job_has_it() {
        let reg = Registry::default();
        // An export started from "a" that has "b" too; cancelled, it still runs until it says so.
        let (export, _) = reg.register("export", &["a".into(), "b".into()]);
        reg.cancel(&export);
        for id in ["a", "b"] {
            assert_eq!(reg.if_idle(id, || "ran"), Err("export"), "{id}");
        }
        assert_eq!(reg.if_idle("c", || "ran"), Ok("ran"));
        reg.finish(&export);
        assert_eq!(reg.if_idle("b", || "ran"), Ok("ran"));
    }

    /// A stand-in engine folder whose interpreter records that it ran, with real checksums.
    fn bundled(f: &mut Fixture) -> (PathBuf, PathBuf) {
        let root = f.t.0.join("splitter");
        let ran = f.t.0.join("ran");
        let interpreter = root.join(f.env.splitter.interpreter());
        fs::create_dir_all(interpreter.parent().unwrap()).unwrap();
        fs::rename(&f.env.python, &interpreter).unwrap();
        fs::write(
            &interpreter,
            format!("#!/bin/sh\ntouch {}\n", ran.display()),
        )
        .unwrap();
        fs::write(root.join("files.json"), "{}").unwrap();
        f.env.python = interpreter;
        f.env.bundle = Some(root.clone());
        (root, ran)
    }

    #[test]
    fn a_damaged_engine_says_so_and_demucs_never_starts() {
        let damage: [fn(&Path); 4] = [
            // No list of files, a file or a binary of it that is missing, weights that are not
            // the pinned ones.
            |root| fs::remove_file(root.join("files.json")).unwrap(),
            |root| fs::write(root.join("files.json"), r#"{"python/lib/torch.so":4}"#).unwrap(),
            |root| fs::write(root.join("files.json"), r#"{"python/lib/torch.so":null}"#).unwrap(),
            |_| {},
        ];
        for break_it in damage {
            let mut f = fixture("");
            let (root, ran) = bundled(&mut f);
            for (path, _) in f.env.splitter.weights("htdemucs") {
                let file = root.join(path);
                fs::create_dir_all(file.parent().unwrap()).unwrap();
                fs::write(file, "not the weights").unwrap();
            }
            break_it(&root);
            let sink = go(&f, &four(), &Slots::new(1), &JobControl::default());
            assert_eq!(sink.last(), "error E_SEP_DAMAGED", "{:?}", sink.events());
            assert!(!ran.exists(), "Demucs ran");
            assert!(leftovers(&f.project).is_empty());
        }
    }

    #[test]
    fn a_checksum_is_compared_file_by_file() {
        let t = Tmp::new("sha");
        fs::write(t.0.join("a"), "abc").unwrap();
        let abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        let is = |sha: &str| hashes_match(&t.0, &[("a".into(), sha.into())]);
        assert!(is(abc));
        assert!(!is(&abc.replace('b', "c")));
        assert!(!hashes_match(&t.0, &[("gone".into(), abc.into())]));
    }

    #[test]
    fn a_demucs_run_cannot_reach_hugging_face() {
        let f = fixture(&format!(
            "[ \"$HF_HUB_OFFLINE\" = 1 ] || exit 9; {COPY_STEMS}"
        ));
        let sink = Collect::default();
        let request = Request {
            stem_count: 4,
            model: None,
            advanced: None,
        };
        run_job(
            "j",
            &f.project,
            &request,
            &f.env,
            &Slots::new(1),
            &JobControl::default(),
            &sink,
        );
        assert_eq!(sink.last(), "done cached=false");
    }
}
