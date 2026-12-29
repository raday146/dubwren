//! Auto-Match's command (SPEC.md §4.8.13, Appendix A.1) with the real engine, on a synthetic
//! project with a known offset. Needs `uv` and the bundled ffmpeg.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use dubwren_lib::auto_match::{inputs_hash, run};
use dubwren_lib::drum_loop::load;
use dubwren_lib::engine::{Engine, EngineConfig};
use dubwren_lib::mix_check;
use dubwren_lib::project;
use dubwren_lib::render_preview;
use dubwren_lib::scratch::Records;
use serde_json::{json, Value};

const SR: usize = 44_100;
const BPM: f64 = 90.0;
/// Where the guide's groove starts, which is where the loop belongs.
const TRUE_LAG: f64 = 0.031;
/// (position in beats, kind, gain): a bar that nothing but the true lag lines up with.
const PATTERN: [(f64, u8, f32); 5] = [
    (0.0, 0, 1.0),
    (0.25, 1, 0.5),
    (1.0, 1, 0.8),
    (2.25, 0, 0.7),
    (2.75, 1, 0.6),
];

struct Noise(u64);

impl Noise {
    fn next(&mut self) -> f32 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        #[allow(clippy::cast_precision_loss)]
        let unit = (self.0 >> 11) as f64 / (1u64 << 53) as f64;
        (unit * 2.0 - 1.0) as f32
    }
}

fn hit(kind: u8, noise: &mut Noise) -> Vec<f32> {
    (0..SR * 12 / 100)
        .map(|i| {
            let t = i as f32 / SR as f32;
            if kind == 0 {
                (std::f32::consts::TAU * 55.0 * t).sin() * (-t * 1000.0 / 70.0).exp()
            } else {
                noise.next() * (-t * 1000.0 / 40.0).exp()
            }
        })
        .collect()
}

/// The pattern for `bars` bars at `bpm` from `start_sec`, mono, `total_sec` long.
fn groove(bpm: f64, bars: usize, start_sec: f64, total_sec: f64, seed: u64) -> Vec<f32> {
    let mut noise = Noise(seed);
    let sounds = [hit(0, &mut noise), hit(1, &mut noise)];
    let mut out = vec![0.0f32; (total_sec * SR as f64).round() as usize];
    let beat = 60.0 / bpm;
    for bar in 0..bars {
        for (pos, kind, gain) in PATTERN {
            let at = ((start_sec + (bar as f64 * 4.0 + pos) * beat) * SR as f64).round() as usize;
            for (i, s) in sounds[usize::from(kind)].iter().enumerate() {
                if let Some(slot) = out.get_mut(at + i) {
                    *slot += gain * s;
                }
            }
        }
    }
    out
}

/// A float32 stereo 44.1 kHz WAV of a mono signal.
fn write_wav(path: &Path, mono: &[f32]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let data_len = u32::try_from(mono.len() * 8).unwrap();
    let mut out = Vec::new();
    out.extend(b"RIFF");
    out.extend((36 + data_len).to_le_bytes());
    out.extend(b"WAVEfmt ");
    out.extend(16u32.to_le_bytes());
    out.extend(3u16.to_le_bytes());
    out.extend(2u16.to_le_bytes());
    out.extend(44_100u32.to_le_bytes());
    out.extend((44_100u32 * 8).to_le_bytes());
    out.extend(8u16.to_le_bytes());
    out.extend(32u16.to_le_bytes());
    out.extend(b"data");
    out.extend(data_len.to_le_bytes());
    for s in mono {
        out.extend(s.to_le_bytes());
        out.extend(s.to_le_bytes());
    }
    fs::write(path, out).unwrap();
}

/// A project at 90 BPM with the drums guide, `no_drums`, the conformed source and a drum loop
/// loaded as the key track of a Hybrid Bus.
struct Project {
    dir: PathBuf,
    engine: Engine,
    key: String,
}

fn bus(key: &str, touched: &[&str]) -> Value {
    json!({
        "enabled": true, "members": ["no_drums", key], "keyTrackId": key,
        "duckTargetIds": ["no_drums"], "inserts": {},
        "duck": { "enabled": true, "depthDb": 1.5, "crossoverHz": 150, "releaseMs": 120,
                  "lookaheadMs": 5 },
        "room": { "enabled": false, "irId": "small-room-a", "sends": {}, "returnDb": 0 },
        "glue": { "enabled": false, "thresholdDb": -18, "ratio": 2, "kneeDb": 6, "attackMs": 20,
                  "releaseMs": 200, "makeupDb": 0, "mixPct": 100 },
        "touched": touched, "autoMatch": null,
    })
}

impl Project {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "dubwren-auto-match-{}-{name}/night-drive-a1b2c3",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let mut project = Self {
            dir,
            engine: Engine::new(EngineConfig::dev()),
            key: String::new(),
        };
        project.write(
            "source/source.json",
            &json!({ "name": "Night Drive", "sha256": "abc", "durationSec": 40.0, "lufsI": null,
                     "bpm": { "value": BPM, "source": "user" } }),
        );
        fs::write(project.dir.join("source/original.mp3"), "x").unwrap();
        project.write(
            "stems/htdemucs-ab/separation.json",
            &json!({ "key": "abc|htdemucs|4.1.0", "model": "htdemucs" }),
        );
        let output = |stem: &str, role: &str, raw: &str| {
            json!({ "stem": stem, "role": role, "raw": format!("stems/htdemucs-ab/{raw}"),
                    "prepped": null })
        };
        project.write(
            "prep-state.json",
            &json!({
                "schemaVersion": 1,
                "applied": { "presetId": "drum-replace-prep", "presetVersion": "1.0.0",
                             "presetHash": "cd", "params": {}, "quality": "high" },
                "outputs": [
                    output("no_drums", "main", "derived/no_drums.minus.wav"),
                    output("drums", "guide", "drums.wav"),
                ],
            }),
        );
        let guide = groove(BPM, 14, TRUE_LAG, 40.0, 9);
        let mut noise = Noise(5);
        let pad: Vec<f32> = (0..40 * SR).map(|_| noise.next() * 0.05).collect();
        let stems = project.dir.join("stems/htdemucs-ab");
        write_wav(&stems.join("drums.wav"), &guide);
        write_wav(&stems.join("derived/no_drums.minus.wav"), &pad);
        let source: Vec<f32> = guide.iter().zip(&pad).map(|(g, p)| g + p).collect();
        write_wav(&project.dir.join("source/source.44k1.wav"), &source);
        project.open();
        let loop_in = project.dir.join("../loop-in.wav");
        write_wav(&loop_in, &groove(BPM, 2, 0.0, 2.0 * 4.0 * 60.0 / BPM, 7));
        project.key = load(&project.engine, &project.dir, &loop_in, &|_, _| {}).unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        project.set_bus(&[]);
        project
    }

    fn write(&self, file: &str, value: &Value) {
        let path = self.dir.join(file);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, serde_json::to_vec(value).unwrap()).unwrap();
    }

    fn open(&self) -> Value {
        project::open(&self.engine, &self.dir).unwrap()
    }

    /// The Hybrid Bus as the hybrid workflow creates it, with these pointers touched.
    fn set_bus(&self, touched: &[&str]) {
        let mut doc = self.open();
        doc["hybridBus"] = bus(&self.key, touched);
        assert!(project::save(&self.dir, doc).unwrap().saved);
    }

    fn run(&self, mode: &str) -> Result<Value, dubwren_lib::separate::errors::SepError> {
        run(&self.engine, &self.dir, mode, &|_, _| {})
    }
}

impl Drop for Project {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(self.dir.parent().unwrap());
    }
}

fn near(value: &Value, expected: f64, tolerance: f64) {
    let got = value.as_f64().unwrap();
    assert!(
        (got - expected).abs() <= tolerance,
        "{got} is not {expected} ± {tolerance}"
    );
}

#[test]
fn the_job_answers_with_a_patch_and_the_record_it_was_made_from() {
    let project = Project::new("patch");
    let result = project.run("fill").unwrap();

    let patch = &result["patch"];
    near(
        &patch[format!("/tracks/{}/offsetSec", project.key)],
        TRUE_LAG,
        0.002,
    );
    assert_eq!(patch["/hybridBus/room/sends/no_drums"], -18);
    assert_eq!(patch["/hybridBus/glue/enabled"], true);
    assert!(patch["/hybridBus/glue/thresholdDb"].as_f64().unwrap() <= 0.0);
    assert_eq!(result["record"]["version"], 1);
    assert_eq!(result["record"]["values"], *patch);
    assert_eq!(result["record"]["inputsHash"].as_str().unwrap().len(), 64);
    // Nothing was written: the panel applies the patch as one undo step.
    assert!(project.open()["hybridBus"]["autoMatch"].is_null());
}

#[test]
fn a_touched_field_survives_fill_and_reset_overwrites_it() {
    let project = Project::new("touched");
    project.set_bus(&["/hybridBus/duck/depthDb"]);

    assert!(project.run("fill").unwrap()["patch"]
        .get("/hybridBus/duck/depthDb")
        .is_none());
    assert_eq!(
        project.run("reset").unwrap()["patch"]["/hybridBus/duck/depthDb"],
        1.5
    );
}

#[test]
fn progress_goes_from_aligning_to_the_glue_and_never_reaches_100_before_the_result() {
    let project = Project::new("progress");
    let seen = Mutex::new(Vec::new());
    run(&project.engine, &project.dir, "fill", &|phase, pct| {
        seen.lock().unwrap().push((phase, pct));
    })
    .unwrap();

    let seen = seen.into_inner().unwrap();
    let phases: Vec<&str> = seen.iter().map(|(p, _)| *p).collect();
    assert_eq!(phases.first(), Some(&"aligning"));
    assert!(
        phases.contains(&"analyzing") && phases.contains(&"fitting-glue"),
        "{phases:?}"
    );
    assert!(seen.windows(2).all(|w| w[0].1 <= w[1].1), "{seen:?}");
    assert!(seen.iter().all(|(_, pct)| *pct <= 99));
}

#[test]
fn a_project_without_a_hybrid_bus_or_a_known_mode_is_refused_in_words() {
    let project = Project::new("refused");
    assert_eq!(
        project.run("overwrite").unwrap_err().code,
        "E_MATCH_BAD_MODE"
    );

    let mut doc = project.open();
    doc["hybridBus"] = Value::Null;
    assert!(project::save(&project.dir, doc).unwrap().saved);
    let err = project.run("fill").unwrap_err();
    assert!(err.message.contains("no Hybrid Bus"), "{}", err.message);
}

#[test]
fn the_inputs_hash_is_the_records_once_the_loop_is_placed() {
    let project = Project::new("hash");
    let record = project.run("fill").unwrap()["record"].clone();
    let hash = |doc: &Value| inputs_hash(&project.engine, &project.dir, doc).unwrap();

    let mut doc = project.open();
    assert_ne!(hash(&doc), record["inputsHash"], "not placed yet");
    for track in doc["tracks"].as_array_mut().unwrap() {
        if track["id"] == project.key.as_str() {
            track["offsetSec"] = record["alignment"]["offsetSec"].clone();
        }
    }
    assert_eq!(hash(&doc), record["inputsHash"]);
}

fn records() -> Records {
    Records(std::env::temp_dir().join("dubwren-check-records"))
}

#[test]
fn a_mix_check_renders_the_saved_song_and_then_measures_it() {
    let project = Project::new("mix-check");
    let before = fs::read(project.dir.join("project.json")).unwrap();
    let seen = Mutex::new(Vec::new());
    let result = mix_check::run(&project.engine, &records(), &project.dir, &|phase, pct| {
        seen.lock().unwrap().push((phase, pct));
    })
    .unwrap();

    let checks = result["checks"].as_array().unwrap();
    let ids: Vec<&str> = checks.iter().map(|c| c["id"].as_str().unwrap()).collect();
    assert_eq!(
        ids,
        [
            "loudness",
            "stereo-phase",
            "mono-low-end",
            "loop-timing",
            "loop-phase",
            "clipping"
        ]
    );
    // Never mastered: the check hears Warm at -14 LUFS, less what the limiter takes off a groove
    // that is all transients.
    near(&checks[0]["values"][0]["value"], -15.25, 0.5);
    // The loop is at the start of the song, and belongs a little later.
    near(&checks[3]["values"][0]["value"], TRUE_LAG * 1000.0, 1.0);
    assert_eq!(checks[3]["status"], "warning");

    let seen = seen.into_inner().unwrap();
    assert!(seen.windows(2).all(|w| w[0].1 <= w[1].1), "{seen:?}");
    let renders = seen.iter().filter(|(p, _)| *p == "rendering").count();
    assert!(renders > 10, "the render's own progress: {seen:?}");
    assert_eq!(seen.last().unwrap().0, "checking");

    assert_eq!(fs::read(project.dir.join("project.json")).unwrap(), before);
    let left = fs::read_dir(project.dir.join("renders/previews")).unwrap();
    assert_eq!(left.count(), 0, "the render is not kept");

    // The same project gives the same id, and a change another one.
    let mut doc = project.open();
    let id = |doc: &Value| mix_check::render_id(&project.engine, &project.dir, doc).unwrap();
    assert_eq!(result["renderId"], id(&doc));
    doc["tracks"][0]["faderDb"] = json!(-3);
    assert_ne!(result["renderId"], id(&doc));
}

/// Both slots of the engine's queue can hold a check of one song.
#[test]
fn two_mix_checks_at_once_each_measure_their_own_render() {
    let project = Project::new("mix-check-twice");
    let results: Vec<Value> = std::thread::scope(|s| {
        let check = || mix_check::run(&project.engine, &records(), &project.dir, &|_, _| {});
        let both = [s.spawn(check), s.spawn(check)];
        both.map(|job| job.join().unwrap().unwrap()).into()
    });
    assert_eq!(results[0], results[1]);
    let left = fs::read_dir(project.dir.join("renders/previews")).unwrap();
    assert_eq!(left.count(), 0);
}

#[test]
fn a_mix_check_that_fails_says_why_and_leaves_nothing() {
    let project = Project::new("mix-check-fails");
    fs::remove_file(
        project
            .dir
            .join("stems/htdemucs-ab/derived/no_drums.minus.wav"),
    )
    .unwrap();
    let err = mix_check::run(&project.engine, &records(), &project.dir, &|_, _| {}).unwrap_err();
    assert_eq!(err.code, "E_MIX_CHECK_FAILED");
    assert!(err.message.contains("is missing"), "{}", err.message);
    let left = fs::read_dir(project.dir.join("renders/previews"));
    assert!(left.map_or(0, Iterator::count) == 0);
}

/// The names in `cache/master/` that end in `end`.
fn kept(project: &Project, end: &str) -> usize {
    let names = fs::read_dir(project.dir.join("cache/master")).into_iter();
    let names = names.flatten().flatten().map(|e| e.file_name());
    names.filter(|n| n.to_string_lossy().ends_with(end)).count()
}

#[test]
fn an_exact_preview_is_cut_from_the_song_that_the_mix_check_rendered() {
    let project = Project::new("preview");
    let before = fs::read(project.dir.join("project.json")).unwrap();
    let go = AtomicBool::new(false);
    let preview = |start: f64, seen: &Mutex<Vec<u32>>| {
        let report = |_: &'static str, pct| seen.lock().unwrap().push(pct);
        render_preview::run(
            &project.engine,
            &project.dir,
            (start, start + 10.0),
            &go,
            &report,
        )
    };
    let first = Mutex::new(Vec::new());
    let result = preview(20.0, &first).unwrap();
    assert!(first.into_inner().unwrap().len() > 10, "real progress");
    assert_eq!(result["startSec"], 20.0);
    near(&result["durationSec"], 10.0, 1e-9);
    assert!(result["mixLufsI"].is_f64() && result["lufsI"].is_f64());
    let path = PathBuf::from(result["path"].as_str().unwrap());
    assert!(path.starts_with(project.dir.join("cache/master")) && path.is_file());

    // The next preview and the check render nothing.
    let second = Mutex::new(Vec::new());
    preview(5.0, &second).unwrap();
    assert_eq!(second.into_inner().unwrap(), [1]);
    let phases = Mutex::new(Vec::new());
    mix_check::run(&project.engine, &records(), &project.dir, &|phase, _| {
        phases.lock().unwrap().push(phase);
    })
    .unwrap();
    assert_eq!(phases.into_inner().unwrap(), ["rendering", "checking"]);
    assert_eq!(kept(&project, ".npy"), 1);
    assert_eq!(fs::read(project.dir.join("project.json")).unwrap(), before);

    let outside = render_preview::run(
        &project.engine,
        &project.dir,
        (90.0, 120.0),
        &go,
        &|_, _| {},
    )
    .unwrap_err();
    assert_eq!(outside.code, "E_PREVIEW_FAILED");
    assert_eq!(outside.message, "That range is empty or outside the song.");
}

#[test]
fn a_cancelled_preview_stops_the_engine_and_leaves_nothing_half_made() {
    let project = Project::new("preview-cancel");
    let cancel = AtomicBool::new(false);
    let halves = Mutex::new(0);
    // Cancelled while the engine writes the song: the last quarter of the first render.
    let err = render_preview::run(
        &project.engine,
        &project.dir,
        (0.0, 10.0),
        &cancel,
        &|_, pct| {
            if pct >= 80 {
                *halves.lock().unwrap() += kept(&project, ".tmp");
                cancel.store(true, Ordering::SeqCst);
            }
        },
    )
    .unwrap_err();
    assert_eq!(err.code, "E_JOB_CANCELLED");
    assert!(halves.into_inner().unwrap() > 0, "it was writing");
    assert_eq!((kept(&project, ".tmp"), kept(&project, ".wav")), (0, 0));
    // The next one works.
    cancel.store(false, Ordering::SeqCst);
    render_preview::run(
        &project.engine,
        &project.dir,
        (0.0, 10.0),
        &cancel,
        &|_, _| {},
    )
    .unwrap();
}
