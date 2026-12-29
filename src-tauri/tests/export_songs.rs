//! Export (SPEC.md §4.7.5, Appendix A.1 `export_songs`) with the real engine, on synthetic songs.
//! Needs `uv` and the bundled ffmpeg, which measures the finished songs independently.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::thread;

use dubwren_lib::engine::{Engine, EngineConfig};
use dubwren_lib::export::project;
use dubwren_lib::export::projects::{Exported, Job, Kind, Queued, Settings};
use dubwren_lib::scratch::Records;
use dubwren_lib::separate::errors::SepError;
use dubwren_lib::separate::queue::Queues;
use dubwren_lib::separate::run::JobControl;
use dubwren_lib::separate::service::{JobSink, Progress};
use serde_json::{json, Value};

const SR: f32 = 44_100.0;
const ALL: [Kind; 3] = [Kind::Master, Kind::Mix, Kind::Stems];

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("dubwren-export-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir.canonicalize().unwrap()
}

/// A float32 stereo WAV of beats over a tone, `gain` loud.
fn write_wav(path: &Path, seconds: f32, hz: f32, gain: f32) {
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let frames = (seconds * SR) as u32;
    let mut out = Vec::new();
    out.extend(b"RIFF");
    out.extend((36 + frames * 8).to_le_bytes());
    out.extend(b"WAVEfmt ");
    out.extend(16u32.to_le_bytes());
    out.extend([3, 0, 2, 0]);
    out.extend(44_100u32.to_le_bytes());
    out.extend((44_100u32 * 8).to_le_bytes());
    out.extend([8, 0, 32, 0]);
    out.extend(b"data");
    out.extend((frames * 8).to_le_bytes());
    for i in 0..frames {
        #[allow(clippy::cast_precision_loss)]
        let t = i as f32 / SR;
        let beat = (-(t % 0.5) * 12.0).exp();
        let s = gain * (0.3 + 0.7 * beat) * (std::f32::consts::TAU * hz * t).sin();
        out.extend(s.to_le_bytes());
        out.extend((s * 0.8).to_le_bytes());
    }
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, out).unwrap();
}

fn track(id: &str, name: &str, file: &str, mute: bool) -> Value {
    json!({
        "id": id, "kind": "stem", "name": name, "file": file, "variant": "raw",
        "color": "stem.drums", "trimDb": 0, "faderDb": 0, "pan": 0,
        "hpf": { "enabled": false, "freqHz": 20 }, "lpf": { "enabled": false, "freqHz": 20000 },
        "mute": mute, "solo": false, "offsetSec": 0, "loop": { "enabled": false },
    })
}

/// A separated song of `seconds` in `root`, with two stems called the same and a muted one.
fn song_in(root: &Path, id: &str, seconds: f32, gain: f32) -> PathBuf {
    let dir = root.join(id);
    for (n, file) in ["drums", "bass", "vocals"].into_iter().enumerate() {
        #[allow(clippy::cast_precision_loss)]
        let hz = 110.0 * (n + 1) as f32;
        write_wav(&dir.join(format!("stems/k/{file}.wav")), seconds, hz, gain);
    }
    write_wav(&dir.join("source/original.wav"), seconds, 200.0, 0.5);
    fs::write(
        dir.join("stems/k/separation.json"),
        r#"{"key":"k","model":"htdemucs","demucsVersion":"4.1.0"}"#,
    )
    .unwrap();
    let doc = json!({
        "schemaVersion": 7, "id": id, "name": id, "sampleRate": 44_100,
        "bpm": { "value": 120, "source": "user", "firstBeatSec": 0 },
        "source": { "path": "source/original.wav", "sha256": "5a5a", "durationSec": seconds, "lufsI": null },
        "separation": { "stemsKey": "k", "model": "htdemucs", "stemCount": 4 },
        "prep": null, "hybridBus": null, "sections": [],
        "view": { "grid": { "mode": "bars", "bars": 8, "seconds": 10 }, "showLoudnessLane": false },
        "tracks": [
            track("drums", "Drums", "stems/k/drums.wav", false),
            track("bass", "drums", "stems/k/bass.wav", false),
            track("vocals", "Vocals", "stems/k/vocals.wav", true),
        ],
        "master": null, "export": { "title": "", "artist": "" },
        "updatedAt": "2026-12-15T10:00:00.000Z",
    });
    save(&dir, &doc);
    dir
}

fn open(dir: &Path) -> Value {
    serde_json::from_slice(&fs::read(dir.join("project.json")).unwrap()).unwrap()
}

fn save(dir: &Path, doc: &Value) {
    fs::write(dir.join("project.json"), serde_json::to_vec(doc).unwrap()).unwrap();
}

fn records() -> Records {
    Records(std::env::temp_dir().join("dubwren-export-records"))
}

fn dev_engine() -> Engine {
    Engine::new(EngineConfig::dev())
}

/// Records the job; cancels it at the first progress in `cancel_in`, a project and a phase.
#[derive(Default)]
struct Recorder {
    seen: Mutex<Vec<(String, &'static str, u32)>>,
    done: Mutex<Vec<Value>>,
    control: Arc<JobControl>,
    cancel_in: Option<(&'static str, &'static str)>,
}

impl JobSink for Recorder {
    fn progress(&self, e: &Progress) {
        assert_eq!(e.kind, "export");
        let song = e.project_id.clone().unwrap();
        if self.cancel_in == Some((song.as_str(), e.phase)) {
            self.control.cancel();
        }
        self.seen.lock().unwrap().push((song, e.phase, e.pct));
    }
    fn done(&self, _: &str, result: &Value) {
        self.done.lock().unwrap().push(result.clone());
    }
    fn error(&self, _: &str, e: &SepError) {
        panic!("{}", e.message);
    }
}

fn run(
    engine: &Engine,
    recorder: &Arc<Recorder>,
    songs: &[&Path],
    settings: Settings,
) -> (Value, Exported) {
    let songs: Vec<Queued> = songs
        .iter()
        .map(|dir| {
            let id = dir.file_name().unwrap().to_string_lossy().into_owned();
            (id, Ok(dir.to_path_buf()))
        })
        .collect();
    let (sink, exported): (Arc<dyn JobSink>, _) = (recorder.clone(), Exported::default());
    Job {
        id: "exp-1",
        engine,
        queues: &Queues::default(),
        control: &recorder.control,
        sink: &sink,
        exported: &exported,
        records: &records(),
    }
    .run(&songs, &settings.checked().unwrap());
    let mut done = recorder.done.lock().unwrap();
    assert_eq!(done.len(), 1, "one outcome");
    (done.remove(0), exported)
}

fn settings(files: &[Kind], sample_rate: u32, folder: Option<&Path>) -> Settings {
    Settings {
        files: files.to_vec(),
        sample_rate,
        folder: folder.map(Path::to_owned),
    }
}

/// Every file under `dir`, by relative path.
fn tree(dir: &Path) -> BTreeMap<String, Vec<u8>> {
    fn walk(root: &Path, dir: &Path, all: &mut BTreeMap<String, Vec<u8>>) {
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let name = path.strip_prefix(root).unwrap().display().to_string();
            if path.is_dir() {
                all.insert(format!("{name}/"), Vec::new());
                walk(root, &path, all);
            } else {
                all.insert(name, fs::read(&path).unwrap());
            }
        }
    }
    let mut all = BTreeMap::new();
    walk(dir, dir, &mut all);
    all
}

fn names(dir: &Path) -> Vec<String> {
    tree(dir).into_keys().collect()
}

/// The chunk names of a WAV, and its bits a sample and rate.
fn wav(path: &Path) -> (Vec<String>, u8, u32) {
    let raw = fs::read(path).unwrap();
    let number = |at: usize| u32::from_le_bytes(raw[at..at + 4].try_into().unwrap());
    let (mut chunks, mut at) = (Vec::new(), 12);
    while at < raw.len() {
        chunks.push(String::from_utf8(raw[at..at + 4].to_vec()).unwrap());
        let size = number(at + 4) as usize;
        at += 8 + size + (size & 1);
    }
    assert_eq!(at, raw.len());
    (chunks, raw[34], number(24))
}

/// ffmpeg's own true peak of a file, in dBTP to a tenth.
fn ffmpeg_peak(path: &Path) -> f64 {
    let binaries = Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries");
    let ffmpeg = fs::read_dir(binaries)
        .unwrap()
        .map(|e| e.unwrap().path())
        .find(|p| {
            p.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("ffmpeg-")
        })
        .unwrap();
    let run = Command::new(ffmpeg)
        .args(["-nostdin", "-i"])
        .arg(path)
        .args(["-af", "ebur128=peak=true", "-f", "null", "-"])
        .output()
        .unwrap();
    let text = String::from_utf8_lossy(&run.stderr).into_owned();
    let peak = text.rsplit("Peak:").next().unwrap();
    peak.split_whitespace().next().unwrap().parse().unwrap()
}

#[test]
fn a_song_exports_as_three_kinds_of_file_and_a_manifest() {
    let root = temp_dir("kinds");
    // Two loud stems: the mix goes well above full scale.
    let dir = song_in(&root, "night-a1b2c3", 4.0, 2.0);
    let mut doc = open(&dir);
    doc["export"] = json!({ "title": "9 AM: Live", "artist": "Zoë" });
    save(&dir, &doc);
    // A file of the "Bounce hybrid" that Export replaced.
    let earlier = dir.join("renders/exports/hybrid/night-a1b2c3_hybrid.wav");
    fs::create_dir_all(earlier.parent().unwrap()).unwrap();
    fs::write(&earlier, "an earlier bounce").unwrap();
    let before = tree(&dir);
    let engine = dev_engine();

    let first = Arc::new(Recorder::default());
    let (result, exported) = run(&engine, &first, &[&dir], settings(&ALL, 48_000, None));

    assert_eq!(result["cancelled"], false);
    let done = &result["songs"][0];
    assert_eq!(done["error"], Value::Null);
    let exports = dir.join("renders/exports");
    assert_eq!(
        names(&exports),
        [
            "9 AM_ Live - Zoë (Mix).wav",
            "9 AM_ Live - Zoë (Stems)/",
            "9 AM_ Live - Zoë (Stems)/Drums.wav",
            "9 AM_ Live - Zoë (Stems)/drums (2).wav",
            "9 AM_ Live - Zoë.export-manifest.json",
            "9 AM_ Live - Zoë.wav",
            "hybrid/",
            "hybrid/night-a1b2c3_hybrid.wav",
        ]
    );
    for (name, bits) in [
        ("9 AM_ Live - Zoë.wav", 24),
        ("9 AM_ Live - Zoë (Mix).wav", 32),
        ("9 AM_ Live - Zoë (Stems)/Drums.wav", 32),
    ] {
        let chunks = ["fmt ", "data", "LIST"].map(String::from).to_vec();
        assert_eq!(wav(&exports.join(name)), (chunks, bits, 48_000), "{name}");
    }

    // Measured in the files, and by ffmpeg.
    let (master, mix) = (&done["files"][0], &done["files"][1]);
    let path = |file: &Value| PathBuf::from(file["path"].as_str().unwrap());
    let level = |file: &Value| file["truePeakDbtp"].as_f64().unwrap();
    assert!(level(master) <= -1.0 && ffmpeg_peak(&path(master)) <= -1.0);
    assert!(level(mix) > 3.0, "not clipped: {mix}");
    assert!((level(mix) - ffmpeg_peak(&path(mix))).abs() < 0.2);
    assert!(master["lufsI"].is_number());

    // "Mix without mastering" is the engine's render of the song as it is saved.
    let direct = root.join("direct.wav");
    let params = json!({
        "doc": open(&dir), "projectDir": dir, "out": direct,
        "sampleRate": 48_000, "tags": doc["export"],
    });
    engine.call("render.mix", params).unwrap();
    assert!(fs::read(&direct).unwrap() == fs::read(path(mix)).unwrap());

    let manifest: Value =
        serde_json::from_slice(&fs::read(done["manifest"].as_str().unwrap()).unwrap()).unwrap();
    assert_eq!(
        manifest["master"],
        project::master(&json!({ "master": null }))
    );
    assert_eq!(manifest["master"]["presetId"], "warm");
    assert_eq!(manifest["sourceSha256"], "5a5a");
    assert_eq!(
        manifest["demucs"],
        json!({ "model": "htdemucs", "version": "4.1.0" })
    );
    assert_eq!(manifest["files"], done["files"]);

    // Only new files: the project's own, the source and the stems too, have the same bytes.
    let after = tree(&dir);
    for (name, bytes) in &before {
        assert!(after[name] == *bytes, "{name} changed");
    }

    // Real progress that only goes up, through all three.
    let seen = first.seen.lock().unwrap();
    assert!(seen.windows(2).all(|w| w[0].2 <= w[1].2), "{seen:?}");
    for phase in ["mastering", "mixing", "stems"] {
        assert!(seen.iter().any(|s| s.1 == phase), "{phase}: {seen:?}");
    }

    // Finder shows what was exported, and nothing else.
    for file in done["files"].as_array().unwrap() {
        assert!(exported.find(&path(file)).is_ok());
    }
    assert!(exported.find(&dir.join("project.json")).is_err());
    assert!(exported.find(&exports.join("../exports")).is_err());
    fs::remove_file(path(mix)).unwrap();
    assert!(exported.find(&path(mix)).is_err());

    // Again: nothing is replaced.
    let kept = tree(&exports);
    let (again, _) = run(
        &engine,
        &Arc::default(),
        &[&dir],
        settings(&[Kind::Master, Kind::Stems], 48_000, None),
    );
    assert_eq!(
        again["songs"][0]["files"][0]["name"],
        "9 AM_ Live - Zoë (2).wav"
    );
    assert_eq!(
        again["songs"][0]["files"][1]["name"],
        "9 AM_ Live - Zoë (Stems) (2)"
    );
    let now = tree(&exports);
    assert!(kept.iter().all(|(name, bytes)| now[name] == *bytes));
    // Without a change the same song gives the same file.
    assert!(now["9 AM_ Live - Zoë (2).wav"] == kept["9 AM_ Live - Zoë.wav"]);
}

#[test]
fn an_mp3_is_made_of_the_finished_song_and_changes_nothing_of_the_wav() {
    let root = temp_dir("mp3");
    let dir = song_in(&root, "night-a1b2c3", 4.0, 0.5);
    let mut doc = open(&dir);
    doc["export"] = json!({ "title": "9 AM", "artist": "", "album": "Al", "year": "2026" });
    save(&dir, &doc);
    let engine = dev_engine();
    let one = |files: &[Kind], folder: &Path| {
        let recorder = Arc::new(Recorder::default());
        run(
            &engine,
            &recorder,
            &[&dir],
            settings(files, 44_100, Some(folder)),
        )
        .0
    };
    let (alone, both) = (root.join("alone"), root.join("both"));
    fs::create_dir_all(&alone).unwrap();
    fs::create_dir_all(&both).unwrap();

    one(&[Kind::Master], &alone);
    let result = one(&[Kind::Mp3, Kind::Master], &both);

    assert_eq!(names(&both), ["9 AM.mp3", "9 AM.wav"]);
    assert_eq!(
        fs::read(alone.join("9 AM.wav")).unwrap(),
        fs::read(both.join("9 AM.wav")).unwrap(),
    );
    let done = &result["songs"][0];
    assert_eq!(done["error"], Value::Null);
    let mp3 = &done["files"][1];
    assert_eq!(mp3["kind"], "mp3");
    assert_eq!(mp3["format"], "mp3");
    assert!(mp3["truePeakDbtp"].is_number() && mp3["lufsI"].is_number());
    let manifest: Value =
        serde_json::from_slice(&fs::read(done["manifest"].as_str().unwrap()).unwrap()).unwrap();
    assert_eq!(manifest["files"], done["files"]);
    assert_eq!(manifest["tags"], doc["export"]);

    // A second time nothing is overwritten.
    one(&[Kind::Master, Kind::Mp3], &both);
    assert_eq!(
        names(&both),
        ["9 AM (2).mp3", "9 AM (2).wav", "9 AM.mp3", "9 AM.wav"]
    );
}

#[test]
fn a_cancel_at_the_mp3_leaves_nothing_of_the_song() {
    let root = temp_dir("mp3-cancel");
    let dir = song_in(&root, "night-a1b2c3", 4.0, 0.5);
    let folder = root.join("out");
    fs::create_dir_all(&folder).unwrap();
    let recorder = Arc::new(Recorder {
        cancel_in: Some(("night-a1b2c3", "mp3")),
        ..Recorder::default()
    });

    let (result, _) = run(
        &dev_engine(),
        &recorder,
        &[&dir],
        settings(&[Kind::Master, Kind::Mp3], 44_100, Some(&folder)),
    );

    assert_eq!(result, json!({ "songs": [], "cancelled": true }));
    assert!(names(&folder).is_empty(), "{:?}", names(&folder));
}

#[test]
fn ten_songs_run_unattended_and_a_failure_does_not_stop_the_rest() {
    let root = temp_dir("batch");
    let folder = temp_dir("batch-out");
    let dirs: Vec<PathBuf> = (0..10)
        .map(|i| song_in(&root, &format!("song-{i}"), 3.0, 0.3))
        .collect();
    // Each its own sound.
    for (i, dir) in dirs.iter().enumerate() {
        let mut doc = open(dir);
        if i % 2 == 0 {
            doc["master"] = project::master(&doc);
            doc["master"]["loudnessTarget"] = if i % 4 == 0 { json!(-16) } else { Value::Null };
        }
        save(dir, &doc);
    }
    // One was saved by an older version, one is broken in a way only the engine finds.
    let mut old = open(&dirs[1]);
    old["schemaVersion"] = json!(4);
    old["master"] = json!({});
    old["export"] = json!({});
    save(&dirs[1], &old);
    let saved = fs::read(dirs[1].join("project.json")).unwrap();
    fs::write(dirs[4].join("stems/k/bass.wav"), "not audio").unwrap();

    let recorder = Arc::new(Recorder::default());
    let songs: Vec<&Path> = dirs.iter().map(PathBuf::as_path).collect();
    let chosen = settings(&[Kind::Master], 44_100, Some(&folder));
    let (result, _) = run(&dev_engine(), &recorder, &songs, chosen);

    let songs = result["songs"].as_array().unwrap();
    assert_eq!(songs.len(), 10);
    for (i, song) in songs.iter().enumerate() {
        assert_eq!(song["projectId"], format!("song-{i}"));
        if i == 4 {
            assert_eq!(song["error"]["code"], "E_EXPORT_FAILED");
            assert!(!song["error"]["message"].as_str().unwrap().is_empty());
            continue;
        }
        assert_eq!(song["error"], Value::Null, "{song}");
        let path = folder.join(format!("song-{i}.wav"));
        assert_eq!(wav(&path).0, ["fmt ", "data"], "no tags, no other chunk");
        assert!(ffmpeg_peak(&path) <= -1.0);
        let lufs = song["files"][0]["lufsI"].as_f64().unwrap();
        match i % 4 {
            0 => assert!((lufs + 16.0).abs() < 0.7, "{lufs}"),
            2 => assert!(lufs < -10.0),
            _ => assert!((lufs + 14.0).abs() < 1.0, "{lufs}"),
        }
        // The manifest is in the song's own project, and only there.
        assert_eq!(
            names(&dirs[i].join("renders/exports")),
            [format!("song-{i}.export-manifest.json")]
        );
    }
    assert_eq!(names(&folder).len(), 9);
    assert_eq!(fs::read(dirs[1].join("project.json")).unwrap(), saved);
    assert!(!dirs[1].join("project.v4.json").exists());
    let seen = recorder.seen.lock().unwrap();
    assert!(seen.windows(2).all(|w| w[0].2 <= w[1].2), "{seen:?}");
}

#[test]
fn a_cancel_keeps_the_songs_before_it_and_leaves_nothing_half_written() {
    let root = temp_dir("cancel");
    let folder = temp_dir("cancel-out");
    fs::write(folder.join("the user's.txt"), "mine").unwrap();
    let dirs = [
        song_in(&root, "first", 2.0, 0.3),
        // Long enough to still be at work when the cancel comes.
        song_in(&root, "second", 90.0, 0.3),
        song_in(&root, "third", 2.0, 0.3),
    ];
    let engine = dev_engine();
    let recorder = Arc::new(Recorder {
        cancel_in: Some(("second", "stems")),
        ..Recorder::default()
    });
    let songs: Vec<&Path> = dirs.iter().map(PathBuf::as_path).collect();
    let chosen = settings(&ALL, 44_100, Some(&folder));
    let (result, _) = run(&engine, &recorder, &songs, chosen);

    assert_eq!(result["cancelled"], true);
    assert_eq!(result["songs"].as_array().unwrap().len(), 1);
    assert_eq!(result["songs"][0]["projectId"], "first");
    assert!(!engine.is_running(), "the engine was stopped at its work");
    assert_eq!(
        names(&folder),
        [
            "first (Mix).wav",
            "first (Stems)/",
            "first (Stems)/Drums.wav",
            "first (Stems)/drums (2).wav",
            "first.wav",
            "the user's.txt",
        ]
    );
    assert!(names(&dirs[1].join("renders/exports")).is_empty());

    // The next export starts a new engine.
    let (next, _) = run(
        &engine,
        &Arc::default(),
        &[&dirs[2]],
        settings(&[Kind::Mix], 44_100, Some(&folder)),
    );
    assert_eq!(next["songs"][0]["error"], Value::Null);
}

#[test]
fn a_failure_after_the_first_file_leaves_nothing_of_the_song() {
    let root = temp_dir("fail");
    let folder = temp_dir("fail-out");
    let dir = song_in(&root, "song", 2.0, 0.3);
    // The audio goes to the other folder first; then the manifest cannot be written.
    let exports = dir.join("renders/exports");
    fs::create_dir_all(&exports).unwrap();
    let mut mode = fs::metadata(&exports).unwrap().permissions();
    mode.set_readonly(true);
    let writable = fs::metadata(&exports).unwrap().permissions();
    fs::set_permissions(&exports, mode).unwrap();

    let chosen = settings(&[Kind::Mix, Kind::Stems], 44_100, Some(&folder));
    let (result, _) = run(&dev_engine(), &Arc::default(), &[&dir], chosen);
    fs::set_permissions(&exports, writable).unwrap();

    assert_eq!(
        result["songs"][0]["error"]["message"],
        "That folder cannot be written to."
    );
    assert!(names(&folder).is_empty(), "{:?}", names(&folder));
}

#[test]
fn two_exports_of_one_song_at_the_same_moment_both_get_their_files() {
    let root = temp_dir("race");
    let folder = temp_dir("race-out");
    let dir = song_in(&root, "song", 2.0, 0.3);
    thread::scope(|s| {
        for _ in 0..3 {
            s.spawn(|| {
                let chosen = settings(&ALL, 44_100, Some(&folder));
                let (result, _) = run(&dev_engine(), &Arc::default(), &[&dir], chosen);
                assert_eq!(result["songs"][0]["error"], Value::Null, "{result}");
            });
        }
    });
    let top = names(&folder)
        .into_iter()
        .filter(|n| n.ends_with('/') || !n.contains('/'));
    assert_eq!(top.count(), 9, "{:?}", names(&folder));
    assert_eq!(names(&dir.join("renders/exports")).len(), 3);
    let all = tree(&folder);
    assert!(
        all["song.wav"] == all["song (2).wav"] && all["song.wav"] == all["song (3).wav"],
        "all whole"
    );
}

#[test]
fn settings_that_cannot_be_used_are_refused() {
    let alone = settings(&[Kind::Mp3], 44_100, None).checked();
    assert!(alone.unwrap_err().contains("finished song"));
    let root = temp_dir("settings");
    assert!(settings(&[], 44_100, None).checked().is_err());
    assert!(settings(&[Kind::Mix], 96_000, None).checked().is_err());
    let file = root.join("a.txt");
    fs::write(&file, "x").unwrap();
    for folder in [root.join("missing"), file] {
        assert!(settings(&[Kind::Mix], 44_100, Some(&folder))
            .checked()
            .is_err());
    }
    let link = root.join("link");
    fs::create_dir(root.join("real")).unwrap();
    std::os::unix::fs::symlink(root.join("real"), &link).unwrap();
    let checked = settings(&[Kind::Mix], 44_100, Some(&link))
        .checked()
        .unwrap();
    assert_eq!(checked.folder, Some(root.join("real")));
    // No command, before or after: there is no such setting.
    let odd = json!({ "files": ["mix"], "sampleRate": 44100, "after": "open ." });
    assert!(serde_json::from_value::<Settings>(odd).is_err());
}
