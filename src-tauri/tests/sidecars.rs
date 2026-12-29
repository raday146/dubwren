//! Sidecars (SPEC.md §2.6, §9): each is spawnable from core, the shipped ones are declared to
//! Tauri, and each reports the version pinned in `scripts/sidecars.json`. Needs `scripts/fetch-sidecars.sh` to
//! have run (`just test-rust` does that).

use std::path::PathBuf;

use dubwren_lib::sidecar::{pinned_version, version, Sidecar};
use serde_json::Value;

fn read_json(path: PathBuf) -> Value {
    let raw = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    serde_json::from_str(&raw).expect("valid JSON")
}

fn repo_path(rel: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join(rel)
}

#[test]
fn each_sidecar_spawns_from_core_and_reports_its_pinned_version() {
    for sidecar in Sidecar::ALL {
        let reported = version(sidecar).unwrap_or_else(|e| panic!("{sidecar:?}: {e}"));
        assert_eq!(reported, pinned_version(sidecar), "{sidecar:?}");
    }
}

#[test]
fn pinned_versions_are_recorded_for_the_prep_preset_hash() {
    assert_eq!(
        pinned_version(Sidecar::Ffmpeg),
        pinned_version(Sidecar::Ffprobe)
    );
    for sidecar in Sidecar::ALL {
        let v = pinned_version(sidecar);
        assert!(
            v.split('.').count() == 3 && !v.contains(' '),
            "{sidecar:?}: {v}"
        );
    }
}

#[test]
fn tauri_conf_ships_the_sidecars_the_release_runs() {
    let conf = read_json(repo_path("src-tauri/tauri.conf.json"));
    let declared: Vec<&str> = conf["bundle"]["externalBin"]
        .as_array()
        .expect("bundle.externalBin is an array")
        .iter()
        .map(|v| v.as_str().expect("string"))
        .collect();
    // `uv` only starts the engine of a dev build: the app does not carry it.
    assert_eq!(declared, ["binaries/ffmpeg", "binaries/ffprobe"]);
}

#[test]
fn license_data_for_about_screen_is_complete() {
    let root = repo_path("resources/licenses");
    let index = read_json(root.join("index.json"));
    let components = index["components"].as_array().expect("components array");

    let ffmpeg = components
        .iter()
        .find(|c| c["name"] == "FFmpeg")
        .expect("FFmpeg entry");
    assert_eq!(ffmpeg["spdx"], "LGPL-2.1-or-later");
    assert_eq!(ffmpeg["version"], pinned_version(Sidecar::Ffmpeg));
    let offer = ffmpeg["sourceOffer"]
        .as_str()
        .expect("FFmpeg has a source offer");
    assert!(root.join(offer).is_file(), "{offer} is missing");

    // What freezing the engine puts into the app: a Python runtime and PyInstaller's bootloader.
    let named = |name: &str| {
        components
            .iter()
            .find(|c| c["name"] == name)
            .unwrap_or_else(|| panic!("{name} entry"))
    };
    named("Python (in the audio engine)");
    let lock = std::fs::read_to_string(repo_path("engine/uv.lock")).expect("engine/uv.lock");
    let pinned = lock
        .split_once("name = \"pyinstaller\"\nversion = \"")
        .and_then(|(_, rest)| rest.split('"').next())
        .expect("pyinstaller is locked");
    assert_eq!(named("PyInstaller bootloader")["version"], pinned);

    for component in components {
        let files = component["licenseFiles"].as_array().expect("licenseFiles");
        assert!(
            !files.is_empty(),
            "{} has no licence file",
            component["name"]
        );
        for file in files {
            let rel = file.as_str().expect("string");
            assert!(root.join(rel).is_file(), "{rel} is missing");
        }
    }
}

#[test]
fn license_obligations_ship_in_the_bundle() {
    let conf = read_json(repo_path("src-tauri/tauri.conf.json"));
    assert_eq!(
        conf["bundle"]["resources"]["../resources/licenses/"],
        "licenses/"
    );

    let offer = repo_path("resources/licenses/ffmpeg/SOURCE-OFFER.md");
    let offer = std::fs::read_to_string(offer).expect("FFmpeg source offer");
    let tarball = format!(
        "https://ffmpeg.org/releases/ffmpeg-{}.tar.xz",
        pinned_version(Sidecar::Ffmpeg)
    );
    assert!(offer.contains(&tarball), "the offer must name {tarball}");

    let index = read_json(repo_path("resources/licenses/index.json"));
    let names: Vec<&str> = index["components"]
        .as_array()
        .expect("components array")
        .iter()
        .filter_map(|c| c["name"].as_str())
        .collect();
    for model in ["htdemucs", "htdemucs_ft"] {
        let want = format!("Demucs model weights: {model}");
        assert!(names.contains(&want.as_str()), "{want} is missing");
    }
}
