//! The combined prep job (SPEC.md §4.8.2, ADR 0013) against the real engine and ffmpeg sidecar,
//! with a fake Demucs that counts how often it is started. Needs `just fetch-sidecars` and `uv`.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use dubwren_lib::engine::{Engine, EngineConfig};
use dubwren_lib::prep::job::{plan_for, run_prep_job, Context, PrepRequest};
use dubwren_lib::prep::state;
use dubwren_lib::prep::tracks;
use dubwren_lib::separate::errors::SepError;
use dubwren_lib::separate::plan::Advanced;
use dubwren_lib::separate::queue::Queues;
use dubwren_lib::separate::run::JobControl;
use dubwren_lib::separate::service::{EnvSpec, JobSink, Progress};
use dubwren_lib::sidecar::{self, Sidecar};
use serde_json::{json, Map, Value};

const FRAMES: u32 = 44_100;

/// A float32 stereo 44.1 kHz saw wave of the given peak level.
fn write_wav(path: &Path, level: f32) {
    let data_len = FRAMES * 8;
    let mut out = Vec::new();
    out.extend(b"RIFF");
    out.extend((36 + data_len).to_le_bytes());
    out.extend(b"WAVEfmt ");
    out.extend(16u32.to_le_bytes());
    out.extend(3u16.to_le_bytes()); // IEEE float
    out.extend(2u16.to_le_bytes());
    out.extend(44_100u32.to_le_bytes());
    out.extend((44_100u32 * 8).to_le_bytes());
    out.extend(8u16.to_le_bytes());
    out.extend(32u16.to_le_bytes());
    out.extend(b"data");
    out.extend(data_len.to_le_bytes());
    for i in 0..FRAMES {
        #[allow(clippy::cast_precision_loss)]
        let sample = level * ((i % 200) as f32 / 100.0 - 1.0);
        out.extend(sample.to_le_bytes());
        out.extend((sample * 0.5).to_le_bytes());
    }
    fs::write(path, out).unwrap();
}

struct Project {
    root: PathBuf,
    dir: PathBuf,
    /// One line per Demucs start: the model it was asked for.
    demucs_log: PathBuf,
    env: EnvSpec,
}

impl Project {
    fn new(name: &str) -> Self {
        let root =
            std::env::temp_dir().join(format!("dubwren-prepjob-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let dir = root.join("proj");
        fs::create_dir_all(dir.join("source")).unwrap();
        write_wav(&dir.join("source/source.44k1.wav"), 0.8);
        fs::write(
            dir.join("source/source.json"),
            r#"{"sha256":"abc123","durationSec":1.0}"#,
        )
        .unwrap();

        // The "separated" stems the fake Demucs hands out: four different levels.
        let canned = root.join("canned");
        fs::create_dir_all(&canned).unwrap();
        for (stem, level) in [
            ("drums", 0.5),
            ("bass", 0.4),
            ("vocals", 0.3),
            ("other", 0.2),
        ] {
            write_wav(&canned.join(format!("{stem}.wav")), level);
        }
        let demucs_log = root.join("demucs.log");
        let python = root.join("fake-python");
        fs::write(
            &python,
            format!(
                "#!/bin/sh\nwhile [ $# -gt 0 ]; do case \"$1\" in -n) model=$2; shift;; -o) out=$2; shift;; esac; shift; done\n\
                 echo \"$model\" >> {log}\nmkdir -p \"$out/$model\"\n\
                 for s in drums bass vocals other; do cp {canned}/$s.wav \"$out/$model/$s.wav\"; done\n",
                log = demucs_log.display(),
                canned = canned.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&python, fs::Permissions::from_mode(0o755)).unwrap();

        let env = EnvSpec {
            splitter: dubwren_lib::splitter::active(),
            python,
            demucs_version: "4.1.0".into(),
            device: "mps".into(),
            bundle: None,
            ffmpeg: sidecar::path_of(Sidecar::Ffmpeg).expect("run `just fetch-sidecars`"),
            ffprobe: None,
        };
        Self {
            root,
            dir,
            demucs_log,
            env,
        }
    }

    /// How many times Demucs was started, and for which models.
    fn demucs_runs(&self) -> Vec<String> {
        fs::read_to_string(&self.demucs_log)
            .map(|t| t.lines().map(str::to_owned).collect())
            .unwrap_or_default()
    }
}

impl Drop for Project {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

/// The job log: every event a job sends, in order.
#[derive(Default)]
struct JobLog(Mutex<Vec<Entry>>);

#[derive(Debug, Clone)]
enum Entry {
    Progress { phase: String, pct: u32 },
    Stems { stage: String, tracks: Value },
    Done(Value),
    Error(String),
}

impl JobLog {
    fn entries(&self) -> Vec<Entry> {
        self.0.lock().unwrap().clone()
    }

    /// `(phase, pct)` of every progress event.
    fn progress(&self) -> Vec<(String, u32)> {
        self.entries()
            .into_iter()
            .filter_map(|e| match e {
                Entry::Progress { phase, pct } => Some((phase, pct)),
                _ => None,
            })
            .collect()
    }

    fn phases(&self) -> Vec<String> {
        let mut phases: Vec<String> = self.progress().into_iter().map(|(p, _)| p).collect();
        phases.dedup();
        phases
    }

    fn pcts(&self, phases: &[&str]) -> Vec<u32> {
        self.progress()
            .into_iter()
            .filter(|(p, _)| phases.contains(&p.as_str()))
            .map(|(_, pct)| pct)
            .collect()
    }

    fn done(&self) -> Value {
        match self.entries().last() {
            Some(Entry::Done(result)) => result.clone(),
            other => panic!("the job did not finish: {other:?}\n{:#?}", self.entries()),
        }
    }

    fn stems(&self, stage: &str) -> Value {
        self.entries()
            .into_iter()
            .find_map(|e| match e {
                Entry::Stems { stage: s, tracks } if s == stage => Some(tracks),
                _ => None,
            })
            .unwrap_or_else(|| panic!("no `{stage}` stems event"))
    }
}

impl JobSink for JobLog {
    fn progress(&self, e: &Progress) {
        self.0.lock().unwrap().push(Entry::Progress {
            phase: e.phase.to_owned(),
            pct: e.pct,
        });
    }
    fn done(&self, _: &str, result: &Value) {
        self.0.lock().unwrap().push(Entry::Done(result.clone()));
    }
    fn error(&self, _: &str, error: &SepError) {
        self.0
            .lock()
            .unwrap()
            .push(Entry::Error(format!("{}: {}", error.code, error.message)));
    }
    fn stems(&self, _: &str, stage: &str, tracks: &Value) {
        self.0.lock().unwrap().push(Entry::Stems {
            stage: stage.to_owned(),
            tracks: tracks.clone(),
        });
    }
}

struct Rig {
    engine: Engine,
    queues: Queues,
}

impl Rig {
    fn new() -> Self {
        Self {
            engine: Engine::new(EngineConfig::dev()),
            queues: Queues::default(),
        }
    }

    fn run(&self, project: &Project, preset: &str, params: Value, quality: &str) -> JobLog {
        let log = JobLog::default();
        let ctx = Context {
            engine: &self.engine,
            queues: &self.queues,
            env: Some(&project.env),
        };
        run_prep_job(
            "job-1",
            &project.dir,
            &request(preset, params, quality),
            &ctx,
            &JobControl::default(),
            &log,
        );
        log
    }
}

fn request(preset: &str, params: Value, quality: &str) -> PrepRequest {
    PrepRequest {
        preset_id: preset.to_owned(),
        params: params.as_object().cloned().unwrap_or_else(Map::new),
        quality: quality.to_owned(),
        advanced: None,
    }
}

const SEPARATION_PHASES: [&str; 3] = ["queued", "separating", "verifying"];

#[test]
fn changing_the_preset_or_a_knob_after_separation_never_spawns_demucs() {
    let project = Project::new("never-respawn");
    let rig = Rig::new();

    let first = rig.run(&project, "raw", json!({}), "standard");
    first.done();
    assert!(first.phases().contains(&"separating".to_owned()));
    assert_eq!(
        project.demucs_runs(),
        ["htdemucs"],
        "the first run separates once"
    );

    let changes = [
        ("drum-replace-prep", json!({})),
        ("drum-replace-prep", json!({ "method": "add" })),
        ("drum-replace-prep", json!({ "kickRoom": -4.0 })),
        ("drum-replace-prep", json!({ "monoBelow": 80 })),
        ("drum-replace-prep", json!({ "warmth": 40 })),
        ("raw", json!({})),
    ];
    for (preset, params) in changes {
        let log = rig.run(&project, preset, params.clone(), "standard");
        log.done();
        let started: Vec<_> = log
            .phases()
            .into_iter()
            .filter(|p| SEPARATION_PHASES.contains(&p.as_str()))
            .collect();
        assert!(
            started.is_empty(),
            "{preset} {params}: the job log has separation phases {started:?}"
        );
        assert!(
            log.phases().contains(&"prepping".to_owned()),
            "{preset} {params}"
        );
        assert_eq!(
            project.demucs_runs().len(),
            1,
            "{preset} {params} started Demucs again"
        );
    }
}

#[test]
fn the_plan_for_any_preset_or_knob_after_separation_reuses_the_stems() {
    let project = Project::new("plan-reuse");
    let rig = Rig::new();
    rig.run(&project, "raw", json!({}), "standard").done();

    for (preset, params) in [
        ("raw", json!({})),
        ("drum-replace-prep", json!({})),
        ("drum-replace-prep", json!({ "method": "add", "warmth": 0 })),
    ] {
        let (_, plan) = plan_for(
            &rig.engine,
            &project.dir,
            &request(preset, params, "standard"),
        )
        .unwrap();
        assert_eq!(plan["separation"]["action"], "reuse", "{preset}");
    }
    assert_eq!(project.demucs_runs().len(), 1);
}

#[test]
fn speed_controls_that_differ_from_the_stems_plan_a_new_separation() {
    let project = Project::new("plan-advanced");
    let rig = Rig::new();
    rig.run(&project, "raw", json!({}), "standard").done();

    let action = |advanced| {
        let mut asked = request("raw", json!({}), "standard");
        asked.advanced = Some(advanced);
        let (_, plan) = plan_for(&rig.engine, &project.dir, &asked).unwrap();
        plan["separation"]["action"].clone()
    };
    assert_eq!(
        action(Advanced {
            overlap: Some(0.5),
            ..Advanced::default()
        }),
        "run"
    );
    assert_eq!(
        action(Advanced {
            overlap: Some(0.25),
            shifts: Some(0),
            ..Advanced::default()
        }),
        "reuse"
    );
}

#[test]
fn progress_is_weighted_85_2_13_with_a_separation_and_2_13_of_the_rest_without() {
    let project = Project::new("weights");
    let rig = Rig::new();

    let fresh = rig.run(&project, "drum-replace-prep", json!({}), "standard");
    fresh.done();
    let all: Vec<u32> = fresh.progress().into_iter().map(|(_, p)| p).collect();
    assert!(
        all.windows(2).all(|w| w[0] <= w[1]),
        "never goes back: {all:?}"
    );
    assert!(fresh.pcts(&SEPARATION_PHASES).iter().all(|p| *p <= 85));
    assert!(fresh.pcts(&["verifying"]).contains(&85));
    assert!(fresh
        .pcts(&["deriving"])
        .iter()
        .all(|p| (85..=87).contains(p)));
    assert!(fresh
        .pcts(&["prepping"])
        .iter()
        .all(|p| (87..=100).contains(p)));
    assert_eq!(
        fresh.progress().last().unwrap(),
        &("prepping".to_owned(), 100)
    );

    let again = rig.run(
        &project,
        "drum-replace-prep",
        json!({ "warmth": 40 }),
        "standard",
    );
    again.done();
    assert!(again.pcts(&["deriving"]).iter().all(|p| *p <= 13));
    assert!(again
        .pcts(&["prepping"])
        .iter()
        .all(|p| (13..=100).contains(p)));
    assert_eq!(
        again.progress().last().unwrap(),
        &("prepping".to_owned(), 100)
    );

    let raw = rig.run(&project, "raw", json!({}), "standard");
    raw.done();
    assert!(
        raw.pcts(&["deriving"]).is_empty(),
        "nothing to derive for Raw Stems"
    );
    assert!(raw.pcts(&["prepping"]).iter().all(|p| *p <= 100));
}

#[test]
fn stems_become_playable_as_each_stage_finishes() {
    let project = Project::new("stages");
    let rig = Rig::new();
    let log = rig.run(&project, "drum-replace-prep", json!({}), "standard");
    let result = log.done();

    let names = |rows: &Value| -> Vec<String> {
        rows.as_array()
            .unwrap()
            .iter()
            .map(|r| r["id"].as_str().unwrap().to_owned())
            .collect()
    };
    // After separation the guide (raw drums) exists; no_drums does not until it is derived.
    assert_eq!(names(&log.stems("separation")), ["drums.guide"]);
    assert_eq!(names(&log.stems("derive")), ["no_drums", "drums.guide"]);
    let rows = log.stems("prep");
    assert_eq!(names(&rows), ["no_drums", "drums.guide"]);
    assert_eq!(result["tracks"], rows);

    let no_drums = &rows[0];
    assert!(no_drums["raw"]["wav"]
        .as_str()
        .unwrap()
        .ends_with("/derived/no_drums.minus.wav"));
    assert!(no_drums["prepped"]["wav"]
        .as_str()
        .unwrap()
        .contains("/prep/drum-replace-prep@1.0.0-"));
    assert_eq!(no_drums["variant"], "prepped");
    assert_eq!(
        (no_drums["muted"].clone(), no_drums["label"].clone()),
        (json!(false), Value::Null)
    );
    let guide = &rows[1];
    assert_eq!(
        (guide["muted"].clone(), guide["label"].clone()),
        (json!(true), json!("guide"))
    );
    assert!(guide["prepped"]["wav"]
        .as_str()
        .unwrap()
        .ends_with("/drums.guide.wav"));
    let before = log.stems("separation");
    assert!(before[0]["prepped"].is_null() && before[0]["variant"] == "raw");
}

#[test]
fn the_raw_prep_toggle_is_remembered_and_shown_in_the_rows() {
    let project = Project::new("variant");
    let rig = Rig::new();
    rig.run(&project, "drum-replace-prep", json!({}), "standard")
        .done();

    state::set_variant(&project.dir, "no_drums", "raw").unwrap();

    let saved = state::load(&project.dir).unwrap().unwrap();
    assert_eq!(saved.applied.preset_id, "drum-replace-prep");
    let rows = tracks::rows(&rig.engine, &project.dir, &saved).unwrap();
    let variants: Vec<_> = rows
        .iter()
        .map(|r| (r.id.as_str(), r.variant.as_str()))
        .collect();
    assert_eq!(variants, [("no_drums", "raw"), ("drums.guide", "prepped")]);
    assert!(state::set_variant(&project.dir, "vocals", "raw").is_err());
}

#[test]
fn high_quality_swaps_the_model_and_only_a_new_quality_asks_demucs_again() {
    let project = Project::new("quality");
    let rig = Rig::new();

    rig.run(&project, "raw", json!({}), "high").done();
    assert_eq!(project.demucs_runs(), ["htdemucs_ft"]);

    // A standard request may reuse fine-tuned stems; a high one never reuses plain ones.
    rig.run(&project, "drum-replace-prep", json!({}), "standard")
        .done();
    assert_eq!(project.demucs_runs().len(), 1);
    rig.run(
        &project,
        "drum-replace-prep",
        json!({ "warmth": 10 }),
        "high",
    )
    .done();
    assert_eq!(project.demucs_runs().len(), 1);
}

#[test]
fn a_bad_knob_or_preset_fails_the_job_before_anything_runs() {
    let project = Project::new("errors");
    let rig = Rig::new();
    for (preset, params) in [
        ("no-such-preset", json!({})),
        ("drum-replace-prep", json!({ "warmth": 999 })),
        ("drum-replace-prep", json!({ "nonsense": 1 })),
    ] {
        let log = rig.run(&project, preset, params, "standard");
        assert!(
            matches!(log.entries().last(), Some(Entry::Error(m)) if m.starts_with("E_PREP_FAILED")),
            "{preset}: {:?}",
            log.entries()
        );
    }
    assert!(project.demucs_runs().is_empty());
}

#[test]
fn a_cancelled_job_stops_between_stages_without_prepped_files() {
    let project = Project::new("cancel");
    let rig = Rig::new();
    let log = JobLog::default();
    let control = JobControl::default();
    control.cancel();
    let ctx = Context {
        engine: &rig.engine,
        queues: &rig.queues,
        env: Some(&project.env),
    };
    run_prep_job(
        "job-1",
        &project.dir,
        &request("raw", json!({}), "standard"),
        &ctx,
        &control,
        &log,
    );
    assert!(matches!(
        log.entries().last(),
        Some(Entry::Error(m)) if m.starts_with("E_JOB_CANCELLED")
    ));
    assert!(state::load(&project.dir).unwrap().is_none());
}
