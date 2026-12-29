//! The loudness lane's data (SPEC.md §4.4.7): the engine's short-term curve of a project's
//! conformed source, kept under the project's cache.

use std::fs;
use std::path::{Path, PathBuf};

use dubwren_lib::engine::{Engine, EngineConfig};
use dubwren_lib::loudness::source_curve;

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("dubwren-loudness-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("source")).unwrap();
    dir.canonicalize().unwrap()
}

/// A float32 stereo 44.1 kHz WAV of `frames` frames of a constant 0.1.
fn write_wav(path: &Path, frames: u32) {
    let data_len = frames * 8;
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
    for _ in 0..frames * 2 {
        out.extend(0.1f32.to_le_bytes());
    }
    fs::write(path, out).unwrap();
}

#[test]
fn the_curve_of_the_conformed_source_is_kept_under_the_project_cache() {
    let dir = temp_dir("curve");
    write_wav(&dir.join("source/source.44k1.wav"), 5 * 44_100);
    let engine = Engine::new(EngineConfig::dev());

    let curve = source_curve(&engine, &dir).unwrap();

    assert_eq!((curve.hop_ms, curve.window_ms), (100, 3000));
    assert!(curve.file.starts_with(dir.join("cache/loudness")));
    // A 3 s window every 100 ms over 5 s: 21 full windows of one float32 each.
    assert_eq!(fs::metadata(&curve.file).unwrap().len(), 21 * 4);
    let json = serde_json::to_value(&curve).unwrap();
    for key in ["file", "hopMs", "windowMs"] {
        assert!(json.get(key).is_some(), "{key}");
    }

    // The source never changes, so a second ask reads the first answer.
    fs::write(&curve.file, [0u8; 8]).unwrap();
    let again = source_curve(&engine, &dir).unwrap();
    assert_eq!(fs::metadata(&again.file).unwrap().len(), 8);
}

#[test]
fn a_project_without_a_source_says_so() {
    let dir = temp_dir("none");
    let err = source_curve(&Engine::new(EngineConfig::dev()), &dir).unwrap_err();
    assert!(err.contains("no conformed source"), "{err}");
}
