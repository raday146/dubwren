//! The Library's data (SPEC.md §5.2): the projects on disk and a source's waveform.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use dubwren_lib::engine::{Engine, EngineConfig};
use dubwren_lib::library::{list_projects, source_track};

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("dubwren-library-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir.canonicalize().unwrap()
}

/// A project as import leaves it, `age` seconds old.
fn project(root: &Path, id: &str, source_json: &str, age: u64) {
    let source = root.join(id).join("source");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("source.json"), source_json).unwrap();
    let wav = fs::File::create(source.join("source.wav")).unwrap();
    wav.set_modified(SystemTime::now() - Duration::from_secs(age))
        .unwrap();
}

/// What `analyze.importSource` records, plus any `extra` fields.
fn record(extra: &str) -> String {
    format!(
        r#"{{"sr":48000,"channels":2,"durationSec":2.5,"lufsI":null,"truePeakDbtp":-1.0{extra}}}"#
    )
}

#[test]
fn projects_are_listed_newest_first_with_what_import_measured() {
    let root = temp_dir("list");
    project(&root, "old-loop-0a1b2c", &record(""), 60);
    project(&root, "new-3d4e5f", &record(r#","name":"New (v2)""#), 1);
    // Not projects: an import that never finished, a damaged or partial record, a stray file.
    fs::create_dir_all(root.join("half-done-6a7b8c/source")).unwrap();
    project(&root, "damaged-9d0e1f", "{", 0);
    project(&root, "partial-2a3b4c", "{}", 0);
    fs::write(root.join(".DS_Store"), "").unwrap();

    let list = list_projects(&root);

    let names: Vec<_> = list.iter().map(|p| p.name.as_str()).collect();
    // A project from before names were stored goes by its folder, without the short id.
    assert_eq!(names, ["New (v2)", "old-loop"]);
    assert_eq!(list[0].project_dir, root.join("new-3d4e5f"));
    assert_eq!((list[1].sr, list[1].duration_sec), (48_000, 2.5));
    // When each came in, for the Library's rows.
    assert!(list[0].imported_at > list[1].imported_at);
    assert!(list[1].imported_at > 1_700_000_000_000);
    // The UI reads these names (`ImportedSource`).
    let json = serde_json::to_value(&list[1]).unwrap();
    for key in [
        "projectDir",
        "durationSec",
        "lufsI",
        "truePeakDbtp",
        "importedAt",
        "warnings",
    ] {
        assert!(json.get(key).is_some(), "{key}");
    }
}

fn write(root: &Path, file: &str, body: &str) {
    let path = root.join(file);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, body).unwrap();
}

/// A document with what the Library reads; `extra` is more fields.
fn document(updated_at: &str, extra: &str) -> String {
    format!(r#"{{"schemaVersion":4,"updatedAt":"{updated_at}","bpm":{{"value":84.1}}{extra}}}"#)
}

/// Every file under `root` with its bytes and time of change.
fn snapshot(root: &Path) -> Vec<(PathBuf, Vec<u8>, SystemTime)> {
    let mut found = Vec::new();
    for entry in fs::read_dir(root).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            found.push((path.clone(), Vec::new(), modified(&path)));
            found.extend(snapshot(&path));
        } else {
            found.push((path.clone(), fs::read(&path).unwrap(), modified(&path)));
        }
    }
    found.sort();
    found
}

fn modified(path: &Path) -> SystemTime {
    fs::metadata(path).unwrap().modified().unwrap()
}

/// SPEC §5.3: what a song card shows, read without writing anything.
#[test]
fn a_song_card_has_its_saved_time_tempo_state_and_peaks() {
    let root = temp_dir("cards");
    let separated = r#","separation":{"model":"htdemucs_6s","stemCount":6},"tracks":[{"id":"drums","kind":"stem"}]"#;
    let waiting = r#","separation":{"model":"htdemucs","stemCount":4},"tracks":[{"id":"no_drums","kind":"stem"},{"id":"drums.guide","kind":"stem"},{"id":"aux-1","kind":"aux"}]"#;
    let ready = r#","separation":{"model":"htdemucs","stemCount":4},"tracks":[{"id":"drums.guide","kind":"stem"},{"id":"aux-1","kind":"aux","drumLoop":{"nudgeMs":0}}]"#;
    for (id, saved, extra) in [
        ("six-000001", "2026-12-01T00:00:00Z", separated),
        ("waiting-000002", "2026-12-03T00:00:00.5Z", waiting),
        ("ready-000003", "2026-12-02T00:00:00Z", ready),
    ] {
        project(&root, id, &record(""), 60);
        write(
            &root,
            &format!("{id}/project.json"),
            &document(saved, extra),
        );
    }
    write(
        &root,
        "six-000001/cache/peaks/source/source.44k1.4096.peaks",
        "",
    );
    // Separated, but no Prep Preset has run yet, and there is no document.
    project(
        &root,
        "stems-000004",
        &record(r#","bpm":{"value":120,"source":"user"}"#),
        4_000_000,
    );
    write(
        &root,
        "stems-000004/stems/htdemucs-ab/separation.json",
        r#"{"key":"k","model":"htdemucs"}"#,
    );
    // From before there were documents.
    project(&root, "legacy-000005", &record(""), 5_000_000);
    write(
        &root,
        "legacy-000005/prep-state.json",
        r#"{"schemaVersion":1,"applied":{"presetId":"p","presetVersion":"1","presetHash":"h","params":{},"quality":"standard"},"outputs":[{"stem":"drums","role":"guide","raw":"stems/htdemucs-ab/drums.wav","prepped":null}]}"#,
    );
    write(
        &root,
        "legacy-000005/stems/htdemucs-ab/separation.json",
        r#"{"key":"k","model":"htdemucs"}"#,
    );
    // Still songs: their import record is fine.
    project(&root, "damaged-000006", &record(""), 6_000_000);
    write(&root, "damaged-000006/project.json", "{");
    project(&root, "newer-000007", &record(""), 7_000_000);
    write(
        &root,
        "newer-000007/project.json",
        r#"{"schemaVersion":99}"#,
    );
    let before = snapshot(&root);

    let list = list_projects(&root);

    assert_eq!(snapshot(&root), before, "listing writes nothing");
    let cards: Vec<_> = list
        .iter()
        .map(|p| {
            (
                p.name.as_str(),
                p.stem_count,
                p.has_guide,
                p.has_drum_loop,
                p.bpm,
            )
        })
        .collect();
    // Newest save first; a song without a document goes by its import.
    assert_eq!(
        cards,
        [
            ("waiting", Some(4), true, false, Some(84.1)),
            ("ready", Some(4), true, true, Some(84.1)),
            ("six", Some(6), false, false, Some(84.1)),
            ("stems", Some(4), false, false, Some(120.0)),
            ("legacy", Some(4), true, false, None),
            ("damaged", None, false, false, None),
            ("newer", None, false, false, None),
        ]
    );
    assert_eq!(list[0].saved_at, 1_796_256_000_500);
    assert_eq!(list[3].saved_at, list[3].imported_at);
    assert_eq!(list[0].peaks, None);
    assert_eq!(
        list[2].peaks,
        Some(root.join("six-000001/cache/peaks/source/source.44k1.4096.peaks"))
    );
    let json = serde_json::to_value(&list[0]).unwrap();
    for key in [
        "savedAt",
        "bpm",
        "stemCount",
        "hasGuide",
        "hasDrumLoop",
        "peaks",
    ] {
        assert!(json.get(key).is_some(), "{key}");
    }
}

/// SPEC §5.3: the question before a delete names the exports only when the folder has some.
#[test]
fn a_song_says_whether_exports_are_saved_inside_its_folder() {
    let root = temp_dir("exports");
    for (id, file) in [
        ("none-000001", None),
        // An export to another folder leaves only its record here.
        ("record-000002", Some("Song.export-manifest.json")),
        ("unfinished-000003", Some(".export-1-0/Song.wav")),
        ("song-000004", Some("Song.wav")),
        ("stems-000005", Some("stems/take1/drums.wav")),
    ] {
        project(&root, id, &record(""), 60);
        fs::create_dir_all(root.join(id).join("renders/exports/stems")).unwrap();
        if let Some(file) = file {
            write(&root, &format!("{id}/renders/exports/{file}"), "");
        }
    }

    let mut with: Vec<_> = list_projects(&root)
        .into_iter()
        .filter(|p| p.has_exports)
        .map(|p| p.name)
        .collect();
    with.sort();

    assert_eq!(with, ["song", "stems"]);
}

#[test]
fn a_missing_projects_folder_is_an_empty_library() {
    assert!(list_projects(&temp_dir("none").join("Projects")).is_empty());
}

#[test]
fn the_source_waveform_comes_from_peak_files_under_the_project_cache() {
    let dir = temp_dir("peaks");
    let source = dir.join("source");
    fs::create_dir_all(&source).unwrap();
    write_wav(&source.join("source.44k1.wav"), 10_000, 0.5);

    let track = source_track(&Engine::new(EngineConfig::dev()), &dir).unwrap();

    assert_eq!((track.channels, track.frames), (2, 10_000));
    let levels: Vec<u32> = track.peaks.iter().map(|p| p.spp).collect();
    assert_eq!(levels, [256, 1024, 4096]);
    for peak in &track.peaks {
        assert!(
            peak.path.starts_with(dir.join("cache/peaks/source")),
            "{:?}",
            peak.path
        );
        // Per pixel: [min, max] Float32 for each of two channels.
        let pixels = 10_000_usize.div_ceil(peak.spp as usize);
        assert_eq!(
            fs::metadata(&peak.path).unwrap().len(),
            (pixels * 16) as u64
        );
    }
}

/// A float32 stereo WAV: left is a constant `level`, right is silent.
fn write_wav(path: &Path, frames: u32, level: f32) {
    let data_len = frames * 8;
    let mut out = Vec::new();
    out.extend(b"RIFF");
    out.extend((36 + data_len).to_le_bytes());
    out.extend(b"WAVEfmt ");
    out.extend(16u32.to_le_bytes());
    out.extend(3u16.to_le_bytes()); // IEEE float
    out.extend(2u16.to_le_bytes());
    out.extend(44_100u32.to_le_bytes());
    out.extend((44_100u32 * 8).to_le_bytes());
    out.extend(8u16.to_le_bytes());
    out.extend(32u16.to_le_bytes());
    out.extend(b"data");
    out.extend(data_len.to_le_bytes());
    for _ in 0..frames {
        out.extend(level.to_le_bytes());
        out.extend(0f32.to_le_bytes());
    }
    fs::write(path, out).unwrap();
}

#[test]
fn a_song_says_its_sound_and_why_it_cannot_be_exported() {
    let root = temp_dir("export");
    let stem = r#","tracks":[{"id":"bass","kind":"stem","file":"bass.wav"}]"#;
    let safe = r#","master":{"presetId":"safe"}"#;
    for (id, doc) in [
        ("ready-000001", document("", stem).replace(":4,", ":5,")),
        (
            "safe-000002",
            document("", &format!("{stem}{safe}")).replace(":4,", ":5,"),
        ),
        // `master` was always empty before version 5.
        (
            "old-000003",
            document("", &format!(r#"{stem},"master":{{}}"#)),
        ),
        ("gone-000004", document("", stem)),
        ("newer-000005", document("", stem).replace(":4,", ":99,")),
        ("damaged-000006", "{".to_owned()),
    ] {
        project(&root, id, &record(""), 60);
        write(&root, &format!("{id}/project.json"), &doc);
        if id != "gone-000004" {
            write(&root, &format!("{id}/bass.wav"), "");
        }
    }
    project(&root, "new-000007", &record(""), 60);
    let before = snapshot(&root);

    let list = list_projects(&root);

    let of = |id: &str| {
        let song = list.iter().find(|p| p.project_dir.ends_with(id)).unwrap();
        (song.sound.as_str(), song.export_problem.as_deref())
    };
    assert_eq!(of("ready-000001"), ("warm", None));
    assert_eq!(of("safe-000002"), ("safe", None));
    assert_eq!(of("old-000003"), ("warm", None));
    assert_eq!(of("gone-000004"), ("warm", Some("bass.wav is missing")));
    assert_eq!(of("new-000007"), ("warm", Some("Not split yet")));
    assert!(of("newer-000005").1.unwrap().contains("newer version"));
    assert!(of("damaged-000006").1.unwrap().contains("damaged"));
    assert_eq!(snapshot(&root), before, "it only reads");
}
