//! A release build runs only what is inside the app bundle (SPEC.md §2.3, §8.1). Tests are debug
//! builds, so they ask for the release launch explicitly.

use std::path::PathBuf;
use std::process::Command;

use dubwren_lib::bpm::estimate_bpm;
use dubwren_lib::engine::{Engine, EngineConfig, ENGINE_CMD_ENV};
use dubwren_lib::import::import_source;
use dubwren_lib::prep::job::list_presets;
use dubwren_lib::profile::splitter_dir;

/// An app bundle's two folders: `Contents/MacOS` and `Contents/Resources`.
fn bundle(name: &str) -> (PathBuf, PathBuf) {
    let contents = std::env::temp_dir().join(format!(
        "dubwren-bundle-{}-{name}/Dubwren.app/Contents",
        std::process::id()
    ));
    let (macos, resources) = (contents.join("MacOS"), contents.join("Resources"));
    std::fs::create_dir_all(&macos).unwrap();
    std::fs::create_dir_all(&resources).unwrap();
    (macos, resources)
}

fn vars(macos_paths: [(&str, String); 2]) -> Vec<(String, String)> {
    macos_paths
        .into_iter()
        .map(|(var, path)| (var.to_owned(), path))
        .collect()
}

#[test]
fn a_release_launch_resolves_only_bundle_paths() {
    let (macos, resources) = bundle("full");
    let ffmpeg = macos.join("ffmpeg");
    let ffprobe = macos.join("ffprobe");
    std::fs::write(&ffmpeg, "").unwrap();
    std::fs::write(&ffprobe, "").unwrap();

    let config = EngineConfig::for_build(false, &macos, &resources);

    assert_eq!(
        PathBuf::from(&config.program),
        resources.join("engine/dubwren-engine")
    );
    assert_eq!(config.args, ["--stdio"]);
    assert_eq!(
        config.env,
        vars([
            ("DUBWREN_FFMPEG", ffmpeg.to_string_lossy().into_owned()),
            ("DUBWREN_FFPROBE", ffprobe.to_string_lossy().into_owned()),
        ])
    );
}

#[test]
fn a_release_launch_from_an_incomplete_bundle_borrows_nothing_from_the_repo() {
    // This checkout has fetched sidecars and an engine project; neither may stand in.
    let (macos, resources) = bundle("empty");

    let config = EngineConfig::for_build(false, &macos, &resources);

    assert!(PathBuf::from(&config.program).starts_with(&resources));
    assert_eq!(
        config.env,
        vars([
            ("DUBWREN_FFMPEG", String::new()),
            ("DUBWREN_FFPROBE", String::new()),
        ])
    );
}

#[test]
fn a_debug_build_launches_the_repos_engine_through_the_uv_sidecar() {
    let (macos, resources) = bundle("dev");

    let config = EngineConfig::for_build(true, &macos, &resources);

    // A developer's `DUBWREN_ENGINE_CMD` replaces it.
    if std::env::var_os(ENGINE_CMD_ENV).is_none() {
        assert!(
            config.program.contains("/binaries/uv-"),
            "{}",
            config.program
        );
        assert_eq!(config.args[..2], ["run", "--quiet"]);
    }
}

#[test]
fn a_release_build_splits_with_the_engine_in_the_bundle_even_when_it_is_missing() {
    let (_, resources) = bundle("splitter");

    assert_eq!(splitter_dir(&resources, false), resources.join("splitter"));
}

#[test]
fn a_debug_build_falls_back_to_the_engine_built_in_the_repo() {
    let (_, resources) = bundle("dev-splitter");

    assert!(splitter_dir(&resources, true).ends_with("target/splitter"));

    std::fs::create_dir_all(resources.join("splitter")).unwrap();
    std::fs::write(resources.join("splitter/files.json"), "{}").unwrap();
    assert_eq!(splitter_dir(&resources, true), resources.join("splitter"));
}

/// Run by `just bundle`: the release launch against the app it just built. The hello runs a
/// dsp-kernels call; the import and the tempo estimate load the frozen numpy, scipy and soundfile
/// and run the bundled ffmpeg.
#[test]
#[ignore = "needs a built app: just bundle"]
fn the_bundled_engine_answers() {
    let app = std::env::var_os("DUBWREN_BUNDLE").expect("DUBWREN_BUNDLE is the path to the .app");
    let contents = PathBuf::from(app).join("Contents");
    let (macos, resources) = (contents.join("MacOS"), contents.join("Resources"));
    let work = std::env::temp_dir().join(format!("dubwren-smoke-{}", std::process::id()));
    std::fs::create_dir_all(&work).unwrap();
    let click = work.join("click.wav");
    let status = Command::new(macos.join("ffmpeg"))
        .args(["-v", "error", "-y", "-f", "lavfi", "-i"])
        .arg(r"aevalsrc=sin(2*PI*1500*t)*exp(-400*mod(t\,0.6)):d=12")
        .arg(&click)
        .status()
        .unwrap();
    assert!(status.success(), "the bundled ffmpeg runs");
    let mut config = EngineConfig::for_build(false, &macos, &resources);
    // Not the user's Custom Prep Presets.
    config.env.push((
        "DUBWREN_PRESETS_DIR".to_owned(),
        work.join("presets").to_string_lossy().into_owned(),
    ));
    let engine = Engine::new(config);

    let hello = engine.health_check().unwrap();
    assert_eq!(hello["protocol"], 1);
    // The hello runs a dsp-kernels call: the frozen engine carries the PyO3 extension (SPEC §4.8.13).
    assert!(
        hello["capabilities"]
            .as_array()
            .is_some_and(|c| c.iter().any(|name| name == "dsp-kernels")),
        "{hello}"
    );
    // The built-in Prep Presets are data files the freeze has to collect.
    assert!(!list_presets(&engine).unwrap().is_empty());
    let imported = import_source(&engine, &click, &work.join("projects")).unwrap();
    let project = PathBuf::from(imported["projectDir"].as_str().unwrap());
    let bpm = estimate_bpm(&engine, &project).unwrap()["bpm"]
        .as_f64()
        .unwrap();
    assert!((bpm - 100.0).abs() < 2.0, "estimated {bpm}");

    engine.stop();
    std::fs::remove_dir_all(&work).unwrap();
}
