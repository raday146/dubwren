//! The project's `project.json`, its `ProjectDocument` (SPEC §4.2, §4.5): built once for a
//! project that has none, then read and written here. A write goes through a temp file and a
//! rename, one at a time. A save must be based on the document as it is on disk (`updatedAt`), so
//! the UI's autosave cannot undo what a prep run or a new tempo wrote meanwhile.
//!
//! Opening a song of an older schema version never migrates its file. The UI gets it migrated; the
//! first save writes the new version, after copying the old file next to it. Until then the core's
//! own writes change the old file and leave its version as it is.

use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write as _};
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError};

use serde::Serialize;
use serde_json::{json, Value};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

use crate::engine::{engine_message, Engine};
use crate::import::name_from_id;
use crate::prep::state;
use crate::separate::commands::project_dir;
use crate::APP_NAME;

const FILE: &str = "project.json";
const SCHEMA_VERSION: u64 = 7;

static WRITING: Mutex<()> = Mutex::new(());

/// The committed schema, generated from the TS types (`contracts/src/project.ts`).
static SCHEMA: LazyLock<jsonschema::Validator> = LazyLock::new(|| {
    let schema = serde_json::from_str(include_str!("../../contracts/project.schema.json"))
        .expect("the committed schema is JSON");
    jsonschema::validator_for(&schema).expect("the committed schema is a schema")
});

/// A JSON Pointer token (RFC 6901).
fn escape(key: &str) -> String {
    key.replace('~', "~0").replace('/', "~1")
}

/// The Hybrid Bus names only tracks the project has (SPEC §4.8.13): its members, key track, duck
/// targets, and the keys of its inserts and room sends. One problem per unknown id.
fn unknown_bus_tracks(doc: &Value) -> Vec<String> {
    let bus = &doc["hybridBus"];
    if !bus.is_object() {
        return Vec::new();
    }
    let known: Vec<&str> = doc["tracks"]
        .as_array()
        .map(|tracks| tracks.iter().filter_map(|t| t["id"].as_str()).collect())
        .unwrap_or_default();
    let mut named: Vec<(String, &str)> = Vec::new();
    for list in ["members", "duckTargetIds"] {
        for (i, id) in bus[list].as_array().into_iter().flatten().enumerate() {
            named.push((
                format!("/hybridBus/{list}/{i}"),
                id.as_str().unwrap_or_default(),
            ));
        }
    }
    if let Some(id) = bus["keyTrackId"].as_str() {
        named.push(("/hybridBus/keyTrackId".to_owned(), id));
    }
    for (map, at) in [
        (&bus["inserts"], "inserts"),
        (&bus["room"]["sends"], "room/sends"),
    ] {
        for id in map.as_object().into_iter().flat_map(|m| m.keys()) {
            named.push((format!("/hybridBus/{at}/{}", escape(id)), id));
        }
    }
    named
        .into_iter()
        .filter(|(_, id)| !known.contains(id))
        .map(|(at, id)| format!("{at}: there is no track with id {id:?}"))
        .collect()
}

/// What keeps a document from being written: the schema, and the rules it cannot say (the
/// engine's `project.validate` has them too).
fn check(doc: &Value) -> Result<(), String> {
    let mut problems: Vec<String> = SCHEMA
        .iter_errors(doc)
        .take(5)
        .map(|e| format!("{}: {e}", e.instance_path()))
        .collect();
    let separation = &doc["separation"];
    if separation.is_object()
        && (separation["stemCount"] == 6) != (separation["model"] == "htdemucs_6s")
    {
        problems
            .push("/separation/stemCount: is 6 if and only if the model is htdemucs_6s".to_owned());
    }
    problems.extend(unknown_bus_tracks(doc));
    if problems.is_empty() {
        Ok(())
    } else {
        Err(format!(
            "Not saved, the project would be damaged: {}",
            problems.join("; ")
        ))
    }
}

fn lock() -> MutexGuard<'static, ()> {
    WRITING.lock().unwrap_or_else(PoisonError::into_inner)
}

fn damaged(why: impl std::fmt::Display) -> String {
    format!("The project's {FILE} is damaged: {why}")
}

/// The document on disk, `None` when there is none yet.
///
/// # Errors
/// A damaged file, or one from a newer app: neither may be overwritten.
pub(crate) fn read(project: &Path) -> Result<Option<Value>, String> {
    let bytes = match fs::read(project.join(FILE)) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("Could not read the project: {e}")),
    };
    let doc: Value = serde_json::from_slice(&bytes).map_err(damaged)?;
    match doc["schemaVersion"].as_u64() {
        Some(version) if version > SCHEMA_VERSION => Err(format!(
            "This project was saved by a newer version of {APP_NAME}."
        )),
        Some(_) => Ok(Some(doc)),
        None => Err(damaged("no schema version")),
    }
}

/// Stamps a new revision and writes `doc`. The caller holds the lock.
fn write(project: &Path, doc: &mut Value) -> Result<(), String> {
    let now = OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .map_err(|e| e.to_string())?;
    doc["updatedAt"] = json!(now);
    let bytes = serde_json::to_vec_pretty(doc).map_err(|e| e.to_string())?;
    let tmp = project.join(format!(".{FILE}.tmp"));
    fs::write(&tmp, bytes)
        .and_then(|()| fs::rename(&tmp, project.join(FILE)))
        .map_err(|e| format!("Could not save the project: {e}"))?;
    state::forget_legacy(project);
    Ok(())
}

fn is_older(doc: &Value) -> bool {
    doc["schemaVersion"]
        .as_u64()
        .is_some_and(|version| version < SCHEMA_VERSION)
}

/// `doc` at the current schema version, as the engine's `project.validate` migrates it: each step
/// only adds fields with their defaults. For an answer that must not wait for a busy engine.
pub(crate) fn migrated(mut doc: Value) -> Value {
    let version = doc["schemaVersion"].as_u64().unwrap_or(SCHEMA_VERSION);
    if let Some(fields) = doc.as_object_mut().filter(|_| version < SCHEMA_VERSION) {
        for (name, default) in [
            ("prep", Value::Null),
            ("sections", json!([])),
            ("view", default_view()),
            ("hybridBus", Value::Null),
        ] {
            fields.entry(name).or_insert(default);
        }
        // Both were always empty objects before v5.
        if version < 5 {
            fields.insert("master".into(), Value::Null);
            fields.insert("export".into(), no_title());
        }
        fields.insert("schemaVersion".into(), json!(SCHEMA_VERSION));
        let tracks = fields.get_mut("tracks").and_then(Value::as_array_mut);
        for track in tracks.into_iter().flatten() {
            if let Some(track) = track.as_object_mut() {
                track.entry("variant").or_insert(json!("raw"));
            }
        }
    }
    doc
}

fn default_view() -> Value {
    json!({ "grid": { "mode": "bars", "bars": 8, "seconds": 10 }, "showLoudnessLane": false })
}

fn no_title() -> Value {
    json!({ "title": "", "artist": "" })
}

/// Copies the file of an older schema `version` next to it, as `project.v4.json`, before it is
/// replaced. A copy that is there already is never overwritten: this one gets "(2)", unless it is
/// the same. The caller holds the lock.
fn keep_copy(project: &Path, version: &Value) -> Result<(), String> {
    let failed = |e| format!("Not saved: could not keep a copy of the project file as it was: {e}");
    let bytes = fs::read(project.join(FILE)).map_err(failed)?;
    for n in 1_u32.. {
        let path = project.join(match n {
            1 => format!("project.v{version}.json"),
            _ => format!("project.v{version} ({n}).json"),
        });
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut file) => {
                let written = file.write_all(&bytes).and_then(|()| file.sync_all());
                return written.map_err(|e| {
                    let _ = fs::remove_file(&path);
                    failed(e)
                });
            }
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                if fs::read(&path).is_ok_and(|kept| kept == bytes) {
                    return Ok(());
                }
            }
            Err(e) => return Err(failed(e)),
        }
    }
    unreachable!("some number is free")
}

/// The document of a project from before there were documents: its import record, and the last
/// prep run when there was one. It only reads.
pub(crate) fn build(project: &Path) -> Result<Value, String> {
    let source: Value = fs::read(project.join("source/source.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .ok_or("This project has no imported source.")?;
    let id = folder_name(project);
    let name = source["name"]
        .as_str()
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| name_from_id(&id));
    let mut doc = json!({
        "schemaVersion": SCHEMA_VERSION,
        "id": id,
        "name": name,
        "sampleRate": 44_100,
        "bpm": {
            "value": source["bpm"]["value"].as_f64(),
            "source": source["bpm"]["source"].as_str().unwrap_or("estimated"),
            "firstBeatSec": 0.0,
        },
        "source": {
            "path": original(project),
            "sha256": source["sha256"].as_str().unwrap_or_default(),
            "durationSec": source["durationSec"].as_f64().unwrap_or_default(),
            "lufsI": source["lufsI"].as_f64(),
        },
        "separation": null,
        "prep": null,
        "hybridBus": null,
        "sections": [],
        "view": default_view(),
        "tracks": [],
        "master": null,
        "export": no_title(),
        "updatedAt": "",
    });
    if let Some(prepped) = state::legacy(project) {
        state::apply(&mut doc, project, &prepped);
    }
    Ok(doc)
}

pub(crate) fn folder_name(project: &Path) -> String {
    project
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// `source/original.<ext>`, the untouched import.
fn original(project: &Path) -> String {
    let found = fs::read_dir(project.join("source")).ok().and_then(|dir| {
        dir.flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .find(|n| Path::new(n).file_stem().is_some_and(|s| s == "original"))
    });
    format!("source/{}", found.as_deref().unwrap_or("source.44k1.wav"))
}

/// The engine's verdict (`project.validate`): the document, migrated if it was older.
fn validate(engine: &Engine, doc: &Value) -> Result<Value, String> {
    let mut reply = engine
        .call("project.validate", json!({ "doc": doc }))
        .map_err(engine_message)?;
    if reply["ok"] == true {
        return Ok(reply["doc"].take());
    }
    let problems: Vec<String> = reply["errors"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|e| {
            let text = |key: &str| e[key].as_str().unwrap_or_default().to_owned();
            format!("{}: {}", text("path"), text("message"))
        })
        .collect();
    Err(damaged(problems.join("; ")))
}

/// `project_open`: the project's document, built first when there is none yet. One of an older
/// schema version is migrated in memory only; its file stays as it is.
///
/// # Errors
/// A user-facing message when the project cannot be read or written, or the engine rejects it.
pub fn open(engine: &Engine, project: &Path) -> Result<Value, String> {
    loop {
        let before = read(project)?;
        let mut found = match &before {
            Some(doc) => doc.clone(),
            None => build(project)?,
        };
        // The folder names the project: a copied or renamed one must not save into another's.
        found["id"] = json!(folder_name(project));
        // Not under the lock: the engine may be busy with another call for minutes.
        let mut doc = validate(engine, &found)?;
        let _one_at_a_time = lock();
        // A tempo saved while there was no document yet is only in the import record.
        if read(project)? != before || (before.is_none() && build(project)? != found) {
            continue;
        }
        if !before.as_ref().is_some_and(|b| is_older(b) || *b == doc) {
            write(project, &mut doc)?;
        }
        return Ok(doc);
    }
}

/// `project_save`'s answer.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveReply {
    pub saved: bool,
    /// The new revision, when saved.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    /// When refused because the project changed meanwhile: the document as it is now.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doc: Option<Value>,
}

/// `project_save`: writes the UI's document if it is valid and based on the one on disk. It is
/// checked here, not by the engine: an autosave must not wait for a busy engine. The first save of
/// a song of an older schema version copies its file first, and writes nothing if that fails.
///
/// # Errors
/// A user-facing message when this is not the project's document, it breaks the schema, or it
/// cannot be written.
pub fn save(project: &Path, mut doc: Value) -> Result<SaveReply, String> {
    if doc["schemaVersion"] != SCHEMA_VERSION || doc["id"] != folder_name(project).as_str() {
        return Err("That is not this project's document.".into());
    }
    check(&doc)?;
    let _one_at_a_time = lock();
    let current = read(project)?.ok_or("This project has not been opened yet.")?;
    if current["updatedAt"] != doc["updatedAt"] {
        let mut current = migrated(current);
        current["id"] = doc["id"].take();
        return Ok(SaveReply {
            saved: false,
            updated_at: None,
            doc: Some(current),
        });
    }
    if is_older(&current) {
        keep_copy(project, &current["schemaVersion"])?;
    }
    write(project, &mut doc)?;
    Ok(SaveReply {
        saved: true,
        updated_at: doc["updatedAt"].as_str().map(str::to_owned),
        doc: None,
    })
}

/// A change the core makes itself: read (or build), change, write. Nothing is written when
/// `change` fails. A file of an older schema version keeps it, so `change` may meet one: it only
/// touches fields that have not changed since.
pub(crate) fn update(
    project: &Path,
    change: impl FnOnce(&mut Value) -> Result<(), String>,
) -> Result<(), String> {
    let _one_at_a_time = lock();
    let mut doc = match read(project)? {
        Some(doc) => doc,
        None => build(project)?,
    };
    change(&mut doc)?;
    write(project, &mut doc)
}

/// Copies a saved tempo into the document, when there is one; the first beat stays.
///
/// # Errors
/// A user-facing message when the document cannot be read or written.
pub fn set_bpm(project: &Path, value: f64, source: &str) -> Result<(), String> {
    let _one_at_a_time = lock();
    let Some(mut doc) = read(project)? else {
        return Ok(());
    };
    let Some(bpm) = doc.get_mut("bpm").and_then(Value::as_object_mut) else {
        return Err(damaged("no tempo"));
    };
    // Opening a song estimates its tempo again: the same one is no change, and no "Last saved".
    if bpm["value"].as_f64() == Some(value) && bpm["source"] == source {
        return Ok(());
    }
    bpm.insert("value".into(), json!(value));
    bpm.insert("source".into(), json!(source));
    write(project, &mut doc)
}

/// The project's document, for the Mix screen.
///
/// # Errors
/// A user-facing message (see [`open`]).
#[tauri::command]
pub async fn project_open(
    engine: tauri::State<'_, Arc<Engine>>,
    project_id: String,
) -> Result<Value, String> {
    let project = project_dir(&project_id)?;
    let engine = Arc::clone(&engine);
    tauri::async_runtime::spawn_blocking(move || open(&engine, &project))
        .await
        .map_err(|e| e.to_string())?
}

/// Saves the UI's document.
///
/// # Errors
/// A user-facing message (see [`save`]).
#[tauri::command]
pub async fn project_save(doc: Value) -> Result<SaveReply, String> {
    let project = project_dir(doc["id"].as_str().unwrap_or_default())?;
    save(&project, doc)
}
