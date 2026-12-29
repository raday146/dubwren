//! The app identity is fixed by SPEC.md §2.7; changing it after the first public build
//! orphans user data, so guard it.

use std::fs;
use std::path::{Path, PathBuf};

use dubwren_lib::profile::identifier;
use serde_json::Value;

fn tauri_conf() -> Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tauri.conf.json");
    let raw = std::fs::read_to_string(path).expect("tauri.conf.json is readable");
    serde_json::from_str(&raw).expect("tauri.conf.json is valid JSON")
}

#[test]
fn the_name_on_screen_is_dubwren() {
    assert_eq!(tauri_conf()["productName"], "Dubwren");
    assert_eq!(dubwren_lib::APP_NAME, "Dubwren");
    // The menu bar takes its name from the package info, the title bar from the window.
    let context = dubwren_lib::context::<tauri::Wry>();
    assert_eq!(context.package_info().name, "Dubwren");
    assert_eq!(context.config().app.windows[0].title, "Dubwren");
}

#[test]
fn the_window_is_never_smaller_than_the_layouts_allow() {
    let window = &tauri_conf()["app"]["windows"][0];
    assert_eq!(
        (&window["minWidth"], &window["minHeight"]),
        (&1024.into(), &700.into())
    );
}

fn files(dir: &Path) -> Vec<PathBuf> {
    fs::read_dir(dir)
        .unwrap()
        .flat_map(|entry| {
            let path = entry.unwrap().path();
            if path.is_dir() {
                files(&path)
            } else {
                vec![path]
            }
        })
        .collect()
}

/// The name has one home, so only `productName` spells it. `profile.rs` names the folders.
#[test]
fn no_message_spells_the_name_out() {
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let mut spelled = Vec::new();
    for dir in ["src-tauri/src", "engine/src", "resources/licenses"] {
        for path in files(&repo.join(dir)) {
            if path.ends_with("profile.rs") {
                continue;
            }
            let Ok(text) = fs::read_to_string(&path) else {
                continue;
            };
            for line in text.lines().filter(|l| !l.trim_start().starts_with("//")) {
                if line.contains("Dubwren") || line.contains("Dubwren") {
                    spelled.push(format!("{}: {line}", path.display()));
                }
            }
        }
    }
    assert!(spelled.is_empty(), "{}", spelled.join("\n"));
}

#[test]
fn identifier_is_the_reverse_dns_github_namespace() {
    assert_eq!(tauri_conf()["identifier"], "io.github.raday146.dubwren");
    assert_eq!(tauri_conf()["identifier"], identifier(false));
    assert_eq!(identifier(true), "io.github.raday146.dubwren.dev");
}
