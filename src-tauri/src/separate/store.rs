//! The project's `stems/` folder: cache lookup by `stemsKey`, output verification and the
//! atomic move into place (§4.2, §4.3).

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::wav;

/// Prefix of in-flight output folders. They live inside `stems/` so the final rename never
/// crosses a filesystem boundary.
const TMP_PREFIX: &str = ".tmp-";

/// `separation.json` (§4.2): what ran, and the key a later separation is matched against.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeparationRecord {
    pub key: String,
    pub model: String,
    pub demucs_version: String,
    pub flags: String,
    pub device: String,
    pub stems: Vec<String>,
    pub duration_sec: f64,
    pub elapsed_sec: f64,
}

#[must_use]
pub fn stems_root(project: &Path) -> PathBuf {
    project.join("stems")
}

#[must_use]
pub fn tmp_dir(project: &Path, job_id: &str) -> PathBuf {
    stems_root(project).join(format!("{TMP_PREFIX}{job_id}"))
}

#[must_use]
pub fn conformed_source(project: &Path) -> PathBuf {
    project.join("source/source.44k1.wav")
}

/// The original file's SHA-256, from `source/source.json` (written by `analyze.importSource`).
#[must_use]
pub fn original_sha256(project: &Path) -> Option<String> {
    let text = fs::read_to_string(project.join("source/source.json")).ok()?;
    serde_json::from_str::<serde_json::Value>(&text)
        .ok()?
        .get("sha256")?
        .as_str()
        .map(str::to_owned)
}

/// `Some(folder)` when `stems/<folder_name>/` holds a `separation.json` with this key and every
/// expected stem file.
#[must_use]
pub fn cached(project: &Path, folder_name: &str, key: &str, stems: &[&str]) -> Option<PathBuf> {
    let dir = stems_root(project).join(folder_name);
    let record: SeparationRecord =
        serde_json::from_slice(&fs::read(dir.join("separation.json")).ok()?).ok()?;
    let complete = stems.iter().all(|s| dir.join(format!("{s}.wav")).is_file());
    (record.key == key && complete).then_some(dir)
}

/// Every expected stem exists and has the source's length +-1 sample.
///
/// # Errors
/// A message naming the first stem that is missing or the wrong length.
pub fn verify(dir: &Path, stems: &[&str], source_frames: u64) -> Result<(), String> {
    for stem in stems {
        let path = dir.join(format!("{stem}.wav"));
        let frames = wav::frame_count(&path)
            .map_err(|e| format!("Stem {stem} is missing or unreadable: {e}"))?;
        if frames.abs_diff(source_frames) > 1 {
            return Err(format!(
                "Stem {stem} has {frames} samples but the source has {source_frames}."
            ));
        }
    }
    Ok(())
}

/// Writes `separation.json` into `dir` (the not-yet-placed folder).
///
/// # Errors
/// Any I/O failure.
pub fn write_record(dir: &Path, record: &SeparationRecord) -> io::Result<()> {
    fs::write(
        dir.join("separation.json"),
        serde_json::to_vec_pretty(record).map_err(io::Error::other)?,
    )
}

/// Moves the finished folder to `stems/<folder_name>/`. A stale folder of the same name (an
/// old or half-written separation) is removed first; rename is atomic within the project.
///
/// # Errors
/// Any I/O failure; the finished folder is left where it was.
pub fn commit(project: &Path, finished: &Path, folder_name: &str) -> io::Result<PathBuf> {
    let target = stems_root(project).join(folder_name);
    if target.exists() {
        fs::remove_dir_all(&target)?;
    }
    fs::rename(finished, &target)?;
    Ok(target)
}

/// Removes `stems/.tmp-*` left by a crash or a previous cancel. Safe because only one
/// separation runs at a time; call it before starting one.
pub fn sweep_orphans(project: &Path) {
    let Ok(entries) = fs::read_dir(stems_root(project)) else {
        return;
    };
    for entry in entries.flatten() {
        if entry.file_name().to_string_lossy().starts_with(TMP_PREFIX) {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::Tmp;

    fn record(key: &str) -> SeparationRecord {
        SeparationRecord {
            key: key.into(),
            model: "htdemucs".into(),
            demucs_version: "4.1.0".into(),
            flags: "f".into(),
            device: "mps".into(),
            stems: vec!["drums".into()],
            duration_sec: 1.0,
            elapsed_sec: 1.0,
        }
    }

    fn finished(t: &Tmp, frames: &[(&str, u32)]) -> PathBuf {
        let dir = t.0.join("stems/.tmp-j1/htdemucs");
        fs::create_dir_all(&dir).unwrap();
        for (stem, n) in frames {
            wav::write_test_wav(&dir.join(format!("{stem}.wav")), *n, 44_100);
        }
        dir
    }

    #[test]
    fn verify_accepts_plus_minus_one_sample_and_rejects_the_rest() {
        let t = Tmp::new("store");
        let dir = finished(&t, &[("drums", 1000), ("bass", 1001)]);
        assert!(verify(&dir, &["drums", "bass"], 1000).is_ok());
        let err = verify(&dir, &["drums", "bass", "vocals"], 1000).unwrap_err();
        assert!(err.contains("vocals"));
        let short = finished(&t, &[("drums", 998)]);
        assert!(verify(&short, &["drums"], 1000)
            .unwrap_err()
            .contains("998"));
    }

    #[test]
    fn commit_moves_the_folder_and_replaces_a_stale_one() {
        let t = Tmp::new("store");
        let dir = finished(&t, &[("drums", 10)]);
        fs::create_dir_all(stems_root(&t.0).join("htdemucs-aa")).unwrap();
        fs::write(stems_root(&t.0).join("htdemucs-aa/stale"), "x").unwrap();
        let target = commit(&t.0, &dir, "htdemucs-aa").unwrap();
        assert!(target.join("drums.wav").is_file());
        assert!(!target.join("stale").exists());
        assert!(!dir.exists());
    }

    #[test]
    fn cache_hits_only_on_same_key_and_complete_stems() {
        let t = Tmp::new("store");
        let dir = finished(&t, &[("drums", 10)]);
        write_record(&dir, &record("k1")).unwrap();
        let target = commit(&t.0, &dir, "htdemucs-aa").unwrap();
        assert_eq!(cached(&t.0, "htdemucs-aa", "k1", &["drums"]), Some(target));
        assert_eq!(cached(&t.0, "htdemucs-aa", "k2", &["drums"]), None);
        assert_eq!(cached(&t.0, "htdemucs-aa", "k1", &["drums", "bass"]), None);
        assert_eq!(cached(&t.0, "htdemucs-bb", "k1", &["drums"]), None);
    }

    #[test]
    fn sweep_removes_only_tmp_folders() {
        let t = Tmp::new("store");
        fs::create_dir_all(stems_root(&t.0).join(".tmp-j9/x")).unwrap();
        fs::create_dir_all(stems_root(&t.0).join("htdemucs-aa")).unwrap();
        sweep_orphans(&t.0);
        assert!(!stems_root(&t.0).join(".tmp-j9").exists());
        assert!(stems_root(&t.0).join("htdemucs-aa").exists());
    }

    #[test]
    fn reads_the_original_hash_from_source_json() {
        let t = Tmp::new("store");
        fs::create_dir_all(t.0.join("source")).unwrap();
        fs::write(t.0.join("source/source.json"), r#"{"sha256":"abc"}"#).unwrap();
        assert_eq!(original_sha256(&t.0).as_deref(), Some("abc"));
        assert_eq!(original_sha256(&t.0.join("nope")), None);
    }
}
