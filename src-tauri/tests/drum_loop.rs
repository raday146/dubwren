//! The Drum Loop slot's commands (SPEC.md §4.8.11, §4.8.14) with the real engine, on synthetic
//! grooves with a known offset. Needs `uv` and the bundled ffmpeg.

use std::fs;
use std::path::{Path, PathBuf};

use dubwren_lib::drum_loop::{align, clear, load, set_nudge};
use dubwren_lib::engine::{Engine, EngineConfig};
use dubwren_lib::hybrid_bus::ensure_bus;
use dubwren_lib::project;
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

/// A prepped project at 90 BPM: no_drums and a muted drums guide whose groove starts at `TRUE_LAG`.
struct Project {
    dir: PathBuf,
    engine: Engine,
}

impl Project {
    fn new(name: &str, guide: &[f32]) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "dubwren-drum-loop-{}-{name}/night-drive-a1b2c3",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let project = Self {
            dir,
            engine: Engine::new(EngineConfig::dev()),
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
        write_wav(&project.dir.join("stems/htdemucs-ab/drums.wav"), guide);
        write_wav(
            &project
                .dir
                .join("stems/htdemucs-ab/derived/no_drums.minus.wav"),
            &vec![0.0; SR],
        );
        project.open();
        project
    }

    fn write(&self, file: &str, value: &Value) {
        let path = self.dir.join(file);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, serde_json::to_vec(value).unwrap()).unwrap();
    }

    /// The document as the app opens it, which the engine checks against the schema.
    fn open(&self) -> Value {
        project::open(&self.engine, &self.dir).unwrap()
    }

    fn drum_loop(&self) -> Option<Value> {
        let doc = self.open();
        doc["tracks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["kind"] == "aux")
            .cloned()
    }

    /// A loop file of `bars` bars at `bpm`, outside the project.
    fn loop_file(&self, bpm: f64, bars: usize) -> PathBuf {
        let path = self.dir.join("../loop-in.wav");
        write_wav(
            &path,
            &groove(bpm, bars, 0.0, bars as f64 * 4.0 * 60.0 / bpm, 7),
        );
        path
    }

    fn load(&self, bpm: f64) -> Result<Value, String> {
        load(&self.engine, &self.dir, &self.loop_file(bpm, 2), &|_, _| {}).map_err(|e| e.message)
    }

    fn align(&self, lag: Option<f64>) -> Value {
        align(&self.engine, &self.dir, lag, &|_, _| {}).unwrap()
    }
}

impl Drop for Project {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(self.dir.parent().unwrap());
    }
}

fn guide() -> Vec<f32> {
    groove(BPM, 14, TRUE_LAG, 40.0, 9)
}

fn near(value: &Value, expected: f64, tolerance: f64) {
    let got = value.as_f64().unwrap();
    assert!(
        (got - expected).abs() <= tolerance,
        "{got} is not {expected} ± {tolerance}"
    );
}

#[test]
fn a_loaded_loop_is_an_aux_track_that_survives_reopening() {
    let project = Project::new("load", &guide());
    let loaded = project.load(BPM).unwrap();

    let id = loaded["id"].as_str().unwrap();
    assert!(project.dir.join(loaded["file"].as_str().unwrap()).is_file());
    assert_eq!(loaded["bars"], 2);
    assert!(loaded["trackFile"]["peaks"].as_array().unwrap().len() == 3);
    let track = project.drum_loop().unwrap();
    assert_eq!(track["id"], id);
    assert_eq!(track["trimDb"], -6.0);
    assert_eq!(track["loop"]["enabled"], true);
    assert_eq!(track["drumLoop"]["guideTrackId"], "drums.guide");
    assert!(track["drumLoop"]["align"].is_null());
    // The tempo the loop was measured at, kept so the badge can say it after a reopen.
    near(&track["drumLoop"]["loopBpm"], BPM, BPM * 0.01);
    assert_eq!(track["drumLoop"]["loopBpm"], loaded["loopBpm"]);
    let doc = project.open();
    // The bus came with it, in the same write, and the app may save the document as it is.
    assert_eq!(doc["hybridBus"]["keyTrackId"], id);
    assert_eq!(doc["hybridBus"]["members"], json!(["no_drums", id]));
    assert!(project::save(&project.dir, doc.clone()).unwrap().saved);
    let guide = doc["tracks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == "drums.guide");
    assert_eq!(guide.unwrap()["mute"], true);
}

#[test]
fn a_loop_1_5_percent_off_the_project_tempo_is_refused_and_leaves_nothing() {
    let project = Project::new("tempo", &guide());
    let message = project.load(BPM * 1.015).unwrap_err();

    assert!(message.contains("BPM"), "{message}");
    assert!(project.drum_loop().is_none());
    let layers = project.dir.join("layers");
    assert!(!layers.exists() || fs::read_dir(layers).unwrap().next().is_none());
    assert!(project.load(BPM * 1.005).is_ok(), "0.5 % off is fine");
}

#[test]
fn aligning_lands_within_2_ms_and_nudging_is_manual_and_persists() {
    let project = Project::new("align", &guide());
    project.load(BPM).unwrap();

    let result = project.align(None);
    assert_eq!(result["applied"], true);
    assert_eq!(project.open()["hybridBus"]["touched"], json!([]));
    near(&result["lagSec"], TRUE_LAG, 0.002);
    let track = project.drum_loop().unwrap();
    near(&track["offsetSec"], TRUE_LAG, 0.002);
    assert_eq!(track["drumLoop"]["align"]["method"], "auto");
    assert_eq!(
        track["drumLoop"]["align"]["alternatives"][0],
        result["lagSec"]
    );

    set_nudge(&project.dir, 10.0).unwrap();
    let track = project.drum_loop().unwrap();
    near(&track["offsetSec"], TRUE_LAG + 0.010, 0.002);
    assert_eq!(track["drumLoop"]["nudgeMs"], 10.0);
    assert_eq!(track["drumLoop"]["align"]["method"], "manual");
    assert!(set_nudge(&project.dir, 51.0).is_err());
}

#[test]
fn an_uncertain_alignment_is_not_applied_until_a_lag_is_picked() {
    // No groove in the guide to lock to: noise.
    let mut noise = Noise(3);
    let guide: Vec<f32> = (0..40 * SR).map(|_| noise.next() * 0.1).collect();
    let project = Project::new("uncertain", &guide);
    project.load(BPM).unwrap();

    let result = project.align(None);
    assert_eq!(result["applied"], false);
    assert!(result["confidence"].as_f64().unwrap() < 0.5);
    assert_eq!(project.drum_loop().unwrap()["offsetSec"], 0.0);
    let kept = project.drum_loop().unwrap()["drumLoop"]["align"].clone();
    assert!(kept["confidence"].as_f64().unwrap() < 0.5, "{kept}");
    assert_eq!(kept["alternatives"], result["alternatives"]);

    let rejected = align(&project.engine, &project.dir, Some(0.123_456), &|_, _| {}).unwrap_err();
    assert_eq!(rejected.code, "E_ALIGN_BAD_LAG");
    assert_eq!(project.drum_loop().unwrap()["offsetSec"], 0.0);

    let picked = result["alternatives"][1].as_f64().unwrap();
    let applied = project.align(Some(picked));
    assert_eq!(applied["applied"], true);
    // The placement is the user's from here on: Auto-Match in `fill` leaves it alone.
    let pointer = format!(
        "/tracks/{}/offsetSec",
        project.drum_loop().unwrap()["id"].as_str().unwrap()
    );
    assert_eq!(project.open()["hybridBus"]["touched"], json!([pointer]));
    project.align(Some(picked));
    assert_eq!(project.open()["hybridBus"]["touched"], json!([pointer]));
    let track = project.drum_loop().unwrap();
    near(&track["offsetSec"], picked, 1e-9);
    assert_eq!(track["drumLoop"]["align"]["method"], "auto");
}

#[test]
fn clearing_takes_the_loop_out_and_does_nothing_without_one() {
    let project = Project::new("clear", &guide());
    clear(&project.dir).unwrap();
    project.load(BPM).unwrap();
    project.align(None);

    clear(&project.dir).unwrap();

    assert!(project.drum_loop().is_none());
    assert!(project.open()["tracks"]
        .as_array()
        .unwrap()
        .iter()
        .all(|t| t["kind"] == "stem"));
    clear(&project.dir).unwrap();
}

#[test]
fn a_bus_is_created_once_for_a_loop_that_has_none() {
    let project = Project::new("bus", &guide());
    assert!(ensure_bus(&project.dir)
        .unwrap_err()
        .contains("no drum loop"));

    project.load(BPM).unwrap();
    let created = project.open()["hybridBus"].clone();
    let mut doc = project.open();
    doc["hybridBus"] = Value::Null;
    assert!(project::save(&project.dir, doc).unwrap().saved);
    ensure_bus(&project.dir).unwrap();
    let doc = project.open();
    assert_eq!(doc["hybridBus"], created);

    ensure_bus(&project.dir).unwrap();
    assert_eq!(project.open()["updatedAt"], doc["updatedAt"], "no write");
}

#[test]
fn aligning_without_a_loop_says_so() {
    let project = Project::new("noloop", &guide());
    let err = align(&project.engine, &project.dir, None, &|_, _| {}).unwrap_err();
    assert!(err.message.contains("no drum loop"), "{}", err.message);
}
