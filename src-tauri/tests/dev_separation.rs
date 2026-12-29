//! A dev build and an installed release share no state (SPEC.md §8.1). Tests are debug builds,
//! so what they see is what a dev build sees.

use std::path::{Component, Path, PathBuf};

use dubwren_lib::import::projects_root;
use dubwren_lib::prep::custom::presets_dir;
use dubwren_lib::profile::dev_only;
use dubwren_lib::{context, engine_log_path};
use tauri::test::{mock_builder, MockRuntime};
use tauri::Manager;

fn dev_app() -> tauri::App<MockRuntime> {
    mock_builder()
        .build(context::<MockRuntime>())
        .expect("the app context builds")
}

#[test]
fn app_folders_carry_the_dev_identifier() {
    let app = dev_app();
    let path = app.path();
    for dir in [
        path.app_data_dir(),
        path.app_cache_dir(),
        path.app_config_dir(),
        path.app_log_dir(),
    ] {
        let dir = dir.unwrap();
        assert!(
            dir.ends_with("io.github.raday146.dubwren.dev"),
            "{}",
            dir.display()
        );
    }
}

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_owned()
}

fn packaged_projects() -> PathBuf {
    PathBuf::from(std::env::var_os("HOME").unwrap()).join("Music/Dubwren/Projects")
}

#[test]
fn projects_live_in_the_repos_dev_data() {
    let root = projects_root().unwrap();
    assert_eq!(root, repo().join(".dev-data/Projects"));
    // The asset protocol refuses any path with `..` in it.
    assert!(!root.components().any(|c| c == Component::ParentDir));
}

#[test]
fn the_webview_reads_dev_projects_and_not_the_packaged_apps() {
    let app = dev_app();
    let scope = app.asset_protocol_scope();
    let wav = "song-1a2b3c/stems/htdemucs-3d1f170d/drums.wav";
    assert!(scope.is_allowed(projects_root().unwrap().join(wav)));
    assert!(!scope.is_allowed(packaged_projects().join(wav)));
}

#[test]
fn custom_presets_live_in_the_dev_app_data() {
    // `DUBWREN_APP_DIR` would move it; nothing in the tests sets it.
    assert_eq!(
        presets_dir().unwrap(),
        dev_app().path().app_data_dir().unwrap().join("presets")
    );
}

#[test]
fn the_engine_log_is_not_the_packaged_apps() {
    let log = engine_log_path().unwrap();
    assert!(
        log.ends_with("Library/Logs/Dubwren-dev/engine.log"),
        "{}",
        log.display()
    );
}

#[test]
fn a_packaged_build_cannot_be_pointed_at_other_app_folders() {
    let dir = Some("/tmp/elsewhere");
    assert_eq!(dev_only(dir, true), dir);
    assert_eq!(dev_only(dir, false), None);
}
