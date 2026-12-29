//! Import a source through the real engine (SPEC.md §4.2, §4.3): project folder, files, rejection.
//! Fixtures come from `tests/fixtures/make_fixtures.py`.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

use dubwren_lib::bpm::{estimate_bpm, save_bpm};
use dubwren_lib::engine::{Engine, EngineConfig};
use dubwren_lib::import::import_source;

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("dubwren-import-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// The generated fixture directory, built once per test binary.
fn fixture(name: &str) -> PathBuf {
    static DIR: OnceLock<PathBuf> = OnceLock::new();
    let dir = DIR.get_or_init(|| {
        let dir = temp_dir("fixtures");
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let status = Command::new("uv")
            .args(["run", "--quiet", "--project"])
            .arg(root.join("engine"))
            .arg("python")
            .arg(root.join("tests/fixtures/make_fixtures.py"))
            .arg(&dir)
            .status()
            .expect("uv runs the fixture script");
        assert!(status.success());
        dir
    });
    dir.join(name)
}

fn engine() -> Engine {
    Engine::new(EngineConfig::dev())
}

#[test]
fn import_creates_a_project_folder_with_the_source_files() {
    let projects = temp_dir("ok");
    let result = import_source(&engine(), &fixture("stereo_48k.wav"), &projects).unwrap();

    let project = PathBuf::from(result["projectDir"].as_str().unwrap());
    assert_eq!(project.parent().unwrap(), projects);
    let name = project.file_name().unwrap().to_str().unwrap();
    assert!(
        name.starts_with("stereo-48k-"),
        "slug from the file name: {name}"
    );
    for file in ["original.wav", "source.wav", "source.44k1.wav"] {
        assert!(project.join("source").join(file).is_file(), "{file}");
    }
    assert_eq!(result["sr"], 48_000);
    assert!((result["durationSec"].as_f64().unwrap() - 2.0).abs() < 1e-3);
    assert!(result["lufsI"].as_f64().unwrap() < -5.0);
}

#[test]
fn rejected_import_returns_the_engine_message_and_leaves_no_project() {
    let projects = temp_dir("rejected");
    let err = import_source(&engine(), &fixture("too_long.wav"), &projects).unwrap_err();

    assert!(err.contains("30 minutes"), "{err}");
    assert_eq!(std::fs::read_dir(&projects).unwrap().count(), 0);
}

/// A 12 s mono 16-bit WAV with a decaying 1.5 kHz click on every beat of `bpm`.
fn write_click_track(path: &Path, bpm: f64) {
    const SR: u32 = 44_100;
    let beat = 60.0 / bpm;
    let pcm: Vec<i16> = (0..SR * 12)
        .map(|i| {
            let since_click = (f64::from(i) / f64::from(SR)) % beat;
            let tone = (since_click * 1500.0 * std::f64::consts::TAU).sin();
            #[allow(clippy::cast_possible_truncation)]
            let sample = ((-since_click * 400.0).exp() * tone * 20_000.0) as i16;
            sample
        })
        .collect();
    let data_len = u32::try_from(pcm.len() * 2).unwrap();
    let mut wav = Vec::new();
    wav.extend(b"RIFF");
    wav.extend((36 + data_len).to_le_bytes());
    wav.extend(b"WAVEfmt ");
    wav.extend(16u32.to_le_bytes());
    wav.extend(1u16.to_le_bytes()); // PCM
    wav.extend(1u16.to_le_bytes()); // mono
    wav.extend(SR.to_le_bytes());
    wav.extend((SR * 2).to_le_bytes());
    wav.extend(2u16.to_le_bytes());
    wav.extend(16u16.to_le_bytes());
    wav.extend(b"data");
    wav.extend(data_len.to_le_bytes());
    wav.extend(pcm.iter().flat_map(|s| s.to_le_bytes()));
    std::fs::write(path, wav).unwrap();
}

fn saved_bpm(project: &Path) -> serde_json::Value {
    let text = std::fs::read_to_string(project.join("source/source.json")).unwrap();
    serde_json::from_str::<serde_json::Value>(&text).unwrap()["bpm"].clone()
}

#[test]
fn bpm_is_estimated_from_the_imported_source_and_saved_with_the_project() {
    let dir = temp_dir("bpm");
    let click = dir.join("click.wav");
    write_click_track(&click, 100.0);
    let engine = engine();
    let imported = import_source(&engine, &click, &dir.join("projects")).unwrap();
    let project = PathBuf::from(imported["projectDir"].as_str().unwrap());

    let estimate = estimate_bpm(&engine, &project).unwrap();

    let bpm = estimate["bpm"].as_f64().unwrap();
    assert!((bpm - 100.0).abs() < 2.0, "estimated {bpm}");
    assert_eq!(saved_bpm(&project)["source"], "estimated");
    assert_eq!(saved_bpm(&project)["value"].as_f64().unwrap(), bpm);

    save_bpm(&project, bpm * 2.0, "user").unwrap();
    assert_eq!(saved_bpm(&project)["source"], "user");
}

#[test]
fn a_moved_project_is_analysed_where_it_is_now() {
    let dir = temp_dir("moved");
    let click = dir.join("click.wav");
    write_click_track(&click, 100.0);
    let engine = engine();
    let imported = import_source(&engine, &click, &dir.join("old")).unwrap();
    // `source.json` still names the WAV under the old folder, where other audio now sits.
    let old = PathBuf::from(imported["projectDir"].as_str().unwrap());
    let project = dir.join("new-home");
    std::fs::rename(&old, &project).unwrap();
    std::fs::create_dir_all(old.join("source")).unwrap();
    write_click_track(&old.join("source/source.44k1.wav"), 140.0);

    let bpm = estimate_bpm(&engine, &project).unwrap()["bpm"]
        .as_f64()
        .unwrap();

    assert!((bpm - 100.0).abs() < 2.0, "estimated {bpm}");
}
