//! `project.json` (SPEC.md §4.2, §4.5): open, save and what the core writes into it, with the
//! real engine checking what comes in. Needs `uv`.

use std::fs;
use std::path::PathBuf;

use dubwren_lib::engine::{Engine, EngineConfig};
use dubwren_lib::prep::state;
use dubwren_lib::project;
use serde_json::{json, Value};

/// A project folder as import leaves it; removed on drop.
struct Project {
    dir: PathBuf,
    engine: Engine,
}

impl Project {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "dubwren-project-{}-{name}/night-drive-a1b2c3",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("source")).unwrap();
        fs::write(dir.join("source/original.mp3"), "x").unwrap();
        let project = Self {
            dir,
            engine: Engine::new(EngineConfig::dev()),
        };
        project.write(
            "source/source.json",
            &json!({
                "name": "Night Drive", "sha256": "abc", "durationSec": 222.0, "lufsI": null,
                "bpm": { "value": 84.0, "source": "user" },
            }),
        );
        project
    }

    fn write(&self, file: &str, value: &Value) {
        let path = self.dir.join(file);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, serde_json::to_vec(value).unwrap()).unwrap();
    }

    fn on_disk(&self) -> Value {
        serde_json::from_slice(&fs::read(self.dir.join("project.json")).unwrap()).unwrap()
    }

    fn open(&self) -> Value {
        project::open(&self.engine, &self.dir).unwrap()
    }

    /// As a Drum Replacement run of before the mixer left it.
    fn prepped(&self) {
        self.write(
            "stems/htdemucs-ab/separation.json",
            &json!({ "key": "abc|htdemucs|4.1.0", "model": "htdemucs" }),
        );
        let output = |stem: &str, role: &str, raw: &str, prepped: &str| {
            json!({ "stem": stem, "role": role, "raw": format!("stems/htdemucs-ab/{raw}"),
                    "prepped": format!("stems/htdemucs-ab/prep/p@1.0.0-1/{prepped}") })
        };
        self.write(
            "prep-state.json",
            &json!({
                "schemaVersion": 1,
                "applied": { "presetId": "drum-replace-prep", "presetVersion": "1.0.0",
                             "presetHash": "cd", "params": { "kickRoom": -3 }, "quality": "high" },
                "outputs": [
                    output("no_drums", "main", "derived/no_drums.minus.wav", "no_drums.wav"),
                    output("drums", "guide", "drums.wav", "drums.guide.wav"),
                ],
                "variants": { "no_drums": "raw" },
            }),
        );
    }
}

impl Drop for Project {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(self.dir.parent().unwrap());
    }
}

fn by_id<'a>(doc: &'a Value, id: &str) -> &'a Value {
    doc["tracks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == id)
        .unwrap_or_else(|| panic!("no track {id} in {doc}"))
}

#[test]
fn a_project_that_was_never_prepped_opens_with_its_source_and_tempo_and_no_tracks() {
    let p = Project::new("fresh");

    let doc = p.open();

    assert_eq!(doc["schemaVersion"], 7);
    assert_eq!(doc["master"], Value::Null);
    assert_eq!(doc["export"], json!({ "title": "", "artist": "" }));
    assert_eq!(doc["hybridBus"], Value::Null);
    assert_eq!(doc["id"], "night-drive-a1b2c3");
    assert_eq!(doc["name"], "Night Drive");
    assert_eq!(
        doc["bpm"],
        json!({ "value": 84.0, "source": "user", "firstBeatSec": 0.0 })
    );
    assert_eq!(
        doc["source"],
        json!({ "path": "source/original.mp3", "sha256": "abc", "durationSec": 222.0,
                "lufsI": null })
    );
    assert_eq!(doc["tracks"], json!([]));
    assert_eq!(
        (&doc["prep"], &doc["separation"]),
        (&json!(null), &json!(null))
    );
    assert_eq!(p.on_disk(), doc, "it is written, not only returned");
    assert_eq!(p.open(), doc, "opening again changes nothing");
}

#[test]
fn a_prepped_project_keeps_its_tracks_variants_and_muted_guide() {
    let p = Project::new("prepped");
    p.prepped();

    let doc = p.open();

    let no_drums = by_id(&doc, "no_drums");
    assert_eq!(
        no_drums["file"],
        "stems/htdemucs-ab/derived/no_drums.minus.wav"
    );
    assert_eq!(
        no_drums["preppedFile"],
        "stems/htdemucs-ab/prep/p@1.0.0-1/no_drums.wav"
    );
    assert_eq!(
        (&no_drums["variant"], &no_drums["mute"], &no_drums["color"]),
        (&json!("raw"), &json!(false), &json!("stem.other"))
    );
    let guide = by_id(&doc, "drums.guide");
    assert_eq!(
        (
            &guide["variant"],
            &guide["mute"],
            &guide["name"],
            &guide["color"]
        ),
        (
            &json!("prepped"),
            &json!(true),
            &json!("drums"),
            &json!("stem.drums")
        )
    );
    assert_eq!(doc["prep"]["presetId"], "drum-replace-prep");
    assert_eq!(
        doc["separation"],
        json!({ "stemsKey": "abc|htdemucs|4.1.0", "model": "htdemucs", "stemCount": 4 })
    );
    assert!(!p.dir.join("prep-state.json").exists(), "moved, not copied");
}

#[test]
fn a_saved_mix_reopens_exactly() {
    let p = Project::new("roundtrip");
    p.prepped();
    let mut doc = p.open();
    doc["tracks"][0]["faderDb"] = json!(null);
    doc["tracks"][0]["pan"] = json!(-0.125);
    doc["tracks"][0]["solo"] = json!(true);
    doc["view"]["grid"] = json!({ "mode": "bars", "bars": 16, "seconds": 30 });
    doc["view"]["showLoudnessLane"] = json!(true);
    doc["sections"] = json!([
        { "id": "s1", "name": "Intro", "startSec": 0.0, "color": "section.1" },
        { "id": "s2", "name": "My drop", "startSec": 31.25, "color": "section.2" },
    ]);

    let reply = project::save(&p.dir, doc.clone()).unwrap();

    assert!(reply.saved);
    doc["updatedAt"] = json!(reply.updated_at.unwrap());
    assert_eq!(p.open(), doc);
    // The new revision is what the next save builds on.
    assert!(project::save(&p.dir, doc).unwrap().saved);
}

#[test]
fn a_save_based_on_an_old_revision_is_refused_and_gets_the_current_document() {
    let p = Project::new("stale");
    let old = p.open();
    let mut newer = old.clone();
    newer["view"]["showLoudnessLane"] = json!(true);
    assert!(project::save(&p.dir, newer).unwrap().saved);
    let before = p.on_disk();

    let reply = project::save(&p.dir, old).unwrap();

    assert!(!reply.saved);
    assert_eq!(reply.doc.unwrap(), before);
    assert_eq!(p.on_disk(), before);
}

#[test]
fn a_save_of_something_else_is_refused() {
    let p = Project::new("wrong");
    let doc = p.open();
    for (field, value) in [("id", json!("other-000000")), ("schemaVersion", json!(2))] {
        let mut bad = doc.clone();
        bad[field] = value;
        assert!(project::save(&p.dir, bad).is_err(), "{field}");
    }
    assert_eq!(p.on_disk(), doc);
}

#[test]
fn a_newer_or_damaged_document_is_never_overwritten() {
    let p = Project::new("newer");
    let mine = p.open();
    for text in [r#"{"schemaVersion":8,"tracks":[]}"#, "{ half a fi"] {
        fs::write(p.dir.join("project.json"), text).unwrap();
        assert!(project::open(&p.engine, &p.dir).is_err(), "{text}");
        assert!(project::save(&p.dir, mine.clone()).is_err(), "{text}");
        assert!(project::set_bpm(&p.dir, 90.0, "user").is_err(), "{text}");
        assert_eq!(
            fs::read_to_string(p.dir.join("project.json")).unwrap(),
            text
        );
    }
}

#[test]
fn a_document_the_engine_rejects_says_where_and_stays_as_it_is() {
    let p = Project::new("invalid");
    let mut doc = p.open();
    doc["view"]["grid"]["bars"] = json!(3);
    p.write("project.json", &doc);

    let err = project::open(&p.engine, &p.dir).unwrap_err();

    assert!(err.contains("/view/grid/bars"), "{err}");
    assert_eq!(p.on_disk(), doc);
}

/// `doc` as the app of schema `version` would have written it.
fn older(mut doc: Value, version: u64) -> Value {
    let object = doc.as_object_mut().unwrap();
    object.insert("schemaVersion".into(), json!(version));
    // Both were empty objects before v5.
    if version < 5 {
        object.insert("master".into(), json!({}));
        object.insert("export".into(), json!({}));
    }
    let added = [
        (2, &["prep"][..]),
        (3, &["sections", "view"]),
        (4, &["hybridBus"]),
    ];
    for (since, fields) in added {
        for field in fields.iter().filter(|_| version < since) {
            object.remove(*field);
        }
    }
    if version < 2 {
        for track in doc["tracks"].as_array_mut().unwrap() {
            track.as_object_mut().unwrap().remove("variant");
        }
    }
    doc
}

impl Project {
    fn bytes(&self, file: &str) -> Vec<u8> {
        fs::read(self.dir.join(file)).unwrap_or_else(|e| panic!("{file}: {e}"))
    }

    /// Puts the project back to how the app of schema `version` left it; returns the file.
    fn left_by(&self, version: u64) -> Vec<u8> {
        let doc = older(self.open(), version);
        self.write("project.json", &doc);
        self.bytes("project.json")
    }
}

#[test]
fn opening_an_older_song_migrates_it_in_memory_and_leaves_its_file_alone() {
    for version in [1, 2, 3, 4, 6] {
        let p = Project::new(&format!("open-v{version}"));
        p.prepped();
        let before = p.left_by(version);

        let doc = p.open();

        assert_eq!(doc["schemaVersion"], 7);
        assert_eq!(doc["master"], Value::Null);
        assert_eq!(doc["export"], json!({ "title": "", "artist": "" }));
        assert_eq!(doc["hybridBus"], Value::Null);
        assert_eq!(doc["sections"], json!([]));
        assert_eq!(p.open(), doc, "and again");
        assert_eq!(p.bytes("project.json"), before, "v{version}");
        assert!(!p.dir.join(format!("project.v{version}.json")).exists());
    }
}

#[test]
fn the_first_save_of_an_older_song_writes_v7_and_keeps_an_exact_copy_of_the_old_file() {
    for version in [1, 2, 3, 4, 6] {
        let p = Project::new(&format!("save-v{version}"));
        let before = p.left_by(version);
        let mut doc = p.open();
        doc["name"] = json!("Night Drive 2");

        let reply = project::save(&p.dir, doc.clone()).unwrap();

        assert!(reply.saved);
        doc["updatedAt"] = json!(reply.updated_at);
        assert_eq!(p.on_disk(), doc);
        let copy = format!("project.v{version}.json");
        assert_eq!(p.bytes(&copy), before);
        // Later saves leave the copy as it is.
        assert!(project::save(&p.dir, doc).unwrap().saved);
        assert_eq!(p.bytes(&copy), before);
        assert_eq!(p.open()["name"], "Night Drive 2");
    }
}

#[test]
fn a_v5_song_keeps_its_saved_master_and_title_and_its_old_file() {
    let p = Project::new("v5-master");
    let presets: Value =
        serde_json::from_str(include_str!("../../contracts/master-presets.json")).unwrap();
    let mut master = presets["presets"]["warm"][0]["settings"].clone();
    for (key, value) in [
        ("presetId", json!("warm")),
        ("presetVersion", json!("1.0.0")),
        ("loudnessTarget", json!(-16)),
    ] {
        master[key] = value;
    }
    let mut doc = older(p.open(), 5);
    doc["master"] = master.clone();
    doc["export"] = json!({ "title": "Regen", "artist": "A" });
    p.write("project.json", &doc);
    let before = p.bytes("project.json");

    let opened = p.open();

    assert_eq!(opened["schemaVersion"], 7);
    assert_eq!(opened["master"], master);
    assert_eq!(opened["export"], doc["export"]);
    assert_eq!(p.bytes("project.json"), before);
    assert!(project::save(&p.dir, opened).unwrap().saved);
    assert_eq!(p.on_disk()["master"], master);
    assert_eq!(p.bytes("project.v5.json"), before);
}

#[test]
fn a_copy_of_the_old_file_that_is_there_already_is_never_overwritten() {
    let p = Project::new("second-copy");
    fs::write(p.dir.join("project.v4.json"), "an earlier copy").unwrap();
    let before = p.left_by(4);
    assert!(project::save(&p.dir, p.open()).unwrap().saved);
    assert_eq!(p.bytes("project.v4.json"), b"an earlier copy");
    assert_eq!(p.bytes("project.v4 (2).json"), before);

    // The same file again (the user put the v4 one back) needs no further copy.
    fs::write(p.dir.join("project.json"), &before).unwrap();
    assert!(project::save(&p.dir, p.open()).unwrap().saved);
    assert!(!p.dir.join("project.v4 (3).json").exists());
}

#[test]
fn a_copy_that_fails_stops_the_save() {
    use std::os::unix::fs::PermissionsExt;
    let p = Project::new("no-copy");
    let before = p.left_by(4);
    let doc = p.open();
    let mode = |mode| fs::set_permissions(&p.dir, fs::Permissions::from_mode(mode)).unwrap();
    mode(0o555);

    let refused = project::save(&p.dir, doc.clone());

    mode(0o755);
    let err = refused.unwrap_err();
    assert!(err.contains("copy"), "{err}");
    assert_eq!(p.bytes("project.json"), before);
    assert!(
        project::save(&p.dir, doc).unwrap().saved,
        "and the next one works"
    );
}

#[test]
fn a_write_of_the_core_to_an_older_file_loses_nothing_and_the_next_save_works() {
    for version in [1, 2, 3, 4, 6] {
        let p = Project::new(&format!("core-write-v{version}"));
        p.prepped();
        p.left_by(version);
        let mut edited = p.open();
        edited["view"]["showLoudnessLane"] = json!(true);

        // A tempo and a track's variant, both written by the core while the song is open as v5.
        dubwren_lib::bpm::save_bpm(&p.dir, 168.0, "user").unwrap();
        state::set_variant(&p.dir, "no_drums", "prepped").unwrap();

        let file = p.on_disk();
        assert_eq!(file["schemaVersion"], version, "the file stays what it was");
        let empty = if version < 5 { json!({}) } else { Value::Null };
        assert_eq!(file["master"], empty);
        let written = p.bytes("project.json");

        // The save based on the document from before is refused, and never answers with a v4 one.
        let reply = project::save(&p.dir, edited).unwrap();
        assert!(!reply.saved);
        let mut now = reply.doc.unwrap();
        assert_eq!(now, p.open(), "core migrates exactly as the engine does");
        assert_eq!(now["bpm"]["value"], 168.0);
        assert_eq!(by_id(&now, "no_drums")["variant"], "prepped");

        now["view"]["showLoudnessLane"] = json!(true);
        assert!(project::save(&p.dir, now).unwrap().saved);
        assert_eq!(p.bytes(&format!("project.v{version}.json")), written);
        let doc = p.open();
        assert_eq!(doc["view"]["showLoudnessLane"], true);
        assert_eq!(doc["bpm"]["value"], 168.0);
        assert_eq!(by_id(&doc, "no_drums")["variant"], "prepped");
    }
}

#[test]
fn a_drum_loop_or_prep_write_to_a_v4_file_loses_nothing_and_the_next_save_works() {
    let p = Project::new("core-write-loop");
    p.prepped();
    let mut doc = p.open();
    let mut track = doc["tracks"][0].clone();
    for (field, value) in [
        ("id", json!("loop")),
        ("kind", json!("aux")),
        ("file", json!("layers/loop.wav")),
        ("variant", json!("raw")),
        ("loop", json!({ "enabled": true })),
        (
            "drumLoop",
            json!({ "guideTrackId": "drums.guide", "align": null, "nudgeMs": 0,
                    "seam": { "mode": "fade", "samples": 220 } }),
        ),
    ] {
        track[field] = value;
    }
    track.as_object_mut().unwrap().remove("preppedFile");
    doc["tracks"].as_array_mut().unwrap().push(track);
    assert!(project::save(&p.dir, doc).unwrap().saved);
    p.left_by(4);

    dubwren_lib::drum_loop::set_nudge(&p.dir, 12.0).unwrap();
    dubwren_lib::hybrid_bus::ensure_bus(&p.dir).unwrap();
    let applied = state::load(&p.dir).unwrap().unwrap();
    state::save(&p.dir, &applied).unwrap();

    assert_eq!(p.on_disk()["schemaVersion"], 4);
    assert_eq!(p.on_disk()["master"], json!({}));
    let written = p.bytes("project.json");
    let mut doc = p.open();
    assert_eq!(by_id(&doc, "loop")["drumLoop"]["nudgeMs"], 12.0);
    assert_eq!(doc["hybridBus"]["keyTrackId"], "loop");
    doc["name"] = json!("Night Drive 2");
    assert!(project::save(&p.dir, doc.clone()).unwrap().saved);
    assert_eq!(p.bytes("project.v4.json"), written);
    let saved = p.open();
    assert_eq!(saved["tracks"], doc["tracks"]);
    assert_eq!(saved["hybridBus"], doc["hybridBus"]);
}

#[test]
fn a_copied_folder_of_an_older_song_answers_with_its_own_id() {
    let p = Project::new("copied-v4");
    let mut other = older(p.open(), 4);
    other["id"] = json!("the-original-ffffff");
    p.write("project.json", &other);

    let mut doc = p.open();
    assert_eq!(doc["id"], "night-drive-a1b2c3");
    assert_eq!(p.on_disk(), other, "opening writes nothing");

    doc["updatedAt"] = json!("before");
    let refused = project::save(&p.dir, doc).unwrap().doc.unwrap();
    assert_eq!(refused["id"], "night-drive-a1b2c3");
    assert!(project::save(&p.dir, refused).unwrap().saved);
}

#[test]
fn the_master_settings_and_the_title_are_saved() {
    let p = Project::new("master");
    let mut doc = p.open();
    let presets: Value =
        serde_json::from_str(include_str!("../../contracts/master-presets.json")).unwrap();
    let sound = &presets["presets"]["vintage"][0];
    let mut master = sound["settings"].clone();
    master["presetId"] = json!("vintage");
    master["presetVersion"] = sound["version"].clone();
    master["loudnessTarget"] = json!(-16);
    doc["master"] = master;
    doc["export"] = json!({ "title": "Regen", "artist": "" });

    let reply = project::save(&p.dir, doc.clone()).unwrap();

    doc["updatedAt"] = json!(reply.updated_at);
    assert_eq!(p.open(), doc);
    doc["master"]["limiter"]["ceilingDbtp"] = json!(0);
    assert!(project::save(&p.dir, doc).is_err());
}

#[test]
fn a_document_with_a_hybrid_bus_and_a_drum_loop_is_saved_and_a_bad_one_is_not() {
    let p = Project::new("hybrid");
    let mut doc = p.open();
    doc["hybridBus"] = json!({
        "enabled": true, "members": ["loop"], "keyTrackId": "loop", "duckTargetIds": [],
        "inserts": { "loop": { "sat": { "enabled": true, "driveDb": 1.5, "mixPct": 20 } } },
        "duck": { "enabled": true, "depthDb": 1.5, "crossoverHz": 150, "releaseMs": 120,
                  "lookaheadMs": 5 },
        "room": { "enabled": false, "irId": "small-room-a", "sends": { "loop": null },
                  "returnDb": 0 },
        "glue": { "enabled": false, "thresholdDb": -18, "ratio": 2, "kneeDb": 6, "attackMs": 20,
                  "releaseMs": 200, "makeupDb": 1.5, "mixPct": 100 },
        "touched": [], "autoMatch": null,
    });
    let mut track = json!({
        "id": "loop", "kind": "aux", "name": "Break", "file": "layers/break.wav",
        "variant": "raw", "color": "stem.drums", "trimDb": 0, "faderDb": 0, "pan": 0,
        "hpf": { "enabled": false, "freqHz": 20 }, "lpf": { "enabled": false, "freqHz": 20000 },
        "mute": false, "solo": false, "offsetSec": 0, "loop": { "enabled": true },
        "drumLoop": { "guideTrackId": "drums", "align": null, "nudgeMs": 0,
                      "seam": { "mode": "fade", "samples": 220 } },
    });
    doc["tracks"] = json!([track.clone()]);
    assert!(project::save(&p.dir, doc.clone()).unwrap().saved);
    let saved = p.open();
    assert_eq!(saved["hybridBus"], doc["hybridBus"]);
    assert_eq!(saved["tracks"][0]["drumLoop"], track["drumLoop"]);

    for (what, bad) in [("driveDb", json!(9)), ("ratio", json!(9))] {
        let mut broken = saved.clone();
        match what {
            "driveDb" => broken["hybridBus"]["inserts"]["loop"]["sat"]["driveDb"] = bad,
            _ => broken["hybridBus"]["glue"]["ratio"] = bad,
        }
        let err = project::save(&p.dir, broken).unwrap_err();
        assert!(err.contains("Not saved"), "{what}: {err}");
    }
    track["drumLoop"]["seam"] = json!({ "mode": "crossfade", "samples": 1 });
    let mut broken = saved.clone();
    broken["tracks"] = json!([track]);
    assert!(project::save(&p.dir, broken).is_err());
}

#[test]
fn a_bus_that_names_a_track_the_project_does_not_have_is_not_saved() {
    let p = Project::new("hybrid-refs");
    let mut doc = p.open();
    doc["tracks"] = json!([]);
    doc["hybridBus"] = json!({
        "enabled": true, "members": ["ghost"], "keyTrackId": "ghost", "duckTargetIds": ["ghost"],
        "inserts": { "ghost": {} },
        "duck": { "enabled": true, "depthDb": 1.5, "crossoverHz": 150, "releaseMs": 120,
                  "lookaheadMs": 5 },
        "room": { "enabled": false, "irId": "small-room-a", "sends": { "ghost": null },
                  "returnDb": 0 },
        "glue": { "enabled": false, "thresholdDb": -18, "ratio": 2, "kneeDb": 6, "attackMs": 20,
                  "releaseMs": 200, "makeupDb": 1.5, "mixPct": 100 },
        "touched": [], "autoMatch": null,
    });
    let err = project::save(&p.dir, doc.clone()).unwrap_err();
    for at in [
        "/hybridBus/members/0",
        "/hybridBus/keyTrackId",
        "/hybridBus/duckTargetIds/0",
        "/hybridBus/inserts/ghost",
        "/hybridBus/room/sends/ghost",
    ] {
        assert!(err.contains(at), "{at} not in: {err}");
    }
    // The same bus with nothing in it names no track.
    doc["hybridBus"]["members"] = json!([]);
    doc["hybridBus"]["keyTrackId"] = Value::Null;
    doc["hybridBus"]["duckTargetIds"] = json!([]);
    doc["hybridBus"]["inserts"] = json!({});
    doc["hybridBus"]["room"]["sends"] = json!({});
    assert!(project::save(&p.dir, doc).unwrap().saved);
}

#[test]
fn a_new_tempo_reaches_the_document_and_keeps_the_first_beat() {
    let p = Project::new("tempo");
    let mut doc = p.open();
    doc["bpm"]["firstBeatSec"] = json!(1.5);
    project::save(&p.dir, doc).unwrap();

    dubwren_lib::bpm::save_bpm(&p.dir, 168.0, "user").unwrap();

    assert_eq!(
        p.open()["bpm"],
        json!({ "value": 168.0, "source": "user", "firstBeatSec": 1.5 })
    );
}

#[test]
fn a_copied_project_folder_saves_into_itself_not_into_the_original() {
    let p = Project::new("copied");
    let mut original = p.open();
    original["id"] = json!("the-original-ffffff");
    p.write("project.json", &original);

    let doc = p.open();

    assert_eq!(doc["id"], "night-drive-a1b2c3");
    assert_eq!(p.on_disk(), doc);
    assert!(project::save(&p.dir, doc).unwrap().saved);
}

#[test]
fn a_tempo_saved_while_the_first_document_is_being_checked_is_not_lost() {
    let mut p = Project::new("race");
    // A stand-in engine that accepts every document, and is so slow the first time that a tempo
    // is saved before it answers.
    let script = r#"
import json, pathlib, sys
source = pathlib.Path(sys.argv[1])
for n, line in enumerate(sys.stdin):
    request = json.loads(line)
    if n == 0:
        record = json.loads(source.read_text())
        record["bpm"] = {"value": 168.0, "source": "user"}
        source.write_text(json.dumps(record))
    reply = {"ok": True, "doc": request["params"]["doc"]}
    print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": reply}), flush=True)
"#;
    let source = p.dir.join("source/source.json");
    p.engine = Engine::new(EngineConfig {
        program: "python3".into(),
        args: vec![
            "-c".into(),
            script.into(),
            source.to_string_lossy().into_owned(),
        ],
        ..EngineConfig::dev()
    });

    assert_eq!(p.open()["bpm"]["value"], 168.0);
    assert_eq!(p.on_disk()["bpm"]["value"], 168.0);
}

#[test]
fn a_save_that_breaks_the_schema_is_refused_and_the_file_stays() {
    let p = Project::new("range");
    p.prepped();
    let doc = p.open();
    let before = fs::read(p.dir.join("project.json")).unwrap();
    for (pointer, value) in [
        ("/tracks/0/pan", json!(2)),
        ("/tracks/0/hpf/freqHz", json!(5000)),
        ("/view/grid/bars", json!(3)),
        ("/tracks/0/variant", json!("loud")),
        // The one rule the schema cannot say.
        ("/separation/stemCount", json!(6)),
    ] {
        let mut bad = doc.clone();
        *bad.pointer_mut(pointer).unwrap() = value;

        let err = project::save(&p.dir, bad).unwrap_err();

        assert!(err.contains(pointer), "{pointer}: {err}");
        assert_eq!(fs::read(p.dir.join("project.json")).unwrap(), before);
    }
}
