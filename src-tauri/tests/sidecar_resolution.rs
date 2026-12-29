//! Sidecars come from the app bundle or, in a dev build, `src-tauri/binaries/`; never from
//! `PATH` (SPEC.md §2.6, §8.1).
//!
//! One test, alone in its file: it replaces `PATH` for the whole test process.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use dubwren_lib::engine::EngineConfig;
use dubwren_lib::sidecar::{locate, path_of, Sidecar, SidecarError};

fn executable(path: &Path) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, "#!/bin/sh\n").unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

#[test]
fn sidecars_never_come_from_path() {
    let tmp = std::env::temp_dir().join(format!("dubwren-sidecars-{}", std::process::id()));
    let _ = fs::remove_dir_all(&tmp);
    let [decoys, bundle, binaries, empty] =
        ["decoys", "bundle", "binaries", "empty"].map(|d| tmp.join(d));
    for sidecar in Sidecar::ALL {
        executable(&decoys.join(sidecar.name()));
    }
    std::env::set_var("PATH", &decoys);

    // With nothing in the bundle or the dev folder, a namesake on PATH is not a sidecar.
    for sidecar in Sidecar::ALL {
        let found = locate(sidecar, Some(&empty), Some(&empty));
        assert!(matches!(found, Err(SidecarError::NotFound(_))), "{found:?}");
    }

    // Packaged: beside the app executable. Dev: else the fetched copy, which a packaged build
    // (no dev folder) never reads.
    let fetched = binaries.join("ffmpeg-aarch64-apple-darwin");
    executable(&fetched);
    let find = |bundle: &Path, dev: Option<&Path>| locate(Sidecar::Ffmpeg, Some(bundle), dev).ok();
    assert_eq!(find(&empty, Some(&binaries)), Some(fetched));
    assert_eq!(find(&empty, None), None);
    executable(&bundle.join("ffmpeg"));
    assert_eq!(find(&bundle, Some(&binaries)), Some(bundle.join("ffmpeg")));

    // What the app really resolves, and launches the engine with, while PATH offers others.
    let dev_binaries = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("binaries");
    let exe_dir = std::env::current_exe().unwrap();
    for sidecar in Sidecar::ALL {
        let path = path_of(sidecar).unwrap();
        assert!(
            path.starts_with(&dev_binaries) || path.parent() == exe_dir.parent(),
            "{}",
            path.display()
        );
    }
    let config = EngineConfig::dev();
    assert_eq!(
        PathBuf::from(&config.program),
        path_of(Sidecar::Uv).unwrap()
    );
    for (var, sidecar) in [
        ("DUBWREN_FFMPEG", Sidecar::Ffmpeg),
        ("DUBWREN_FFPROBE", Sidecar::Ffprobe),
    ] {
        let set = config.env.iter().find(|(k, _)| k == var).unwrap();
        assert_eq!(PathBuf::from(&set.1), path_of(sidecar).unwrap());
    }
    let _ = fs::remove_dir_all(&tmp);
}
