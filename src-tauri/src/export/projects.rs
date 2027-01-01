//! Export (SPEC §4.7.5, Appendix A.1 `export_songs`): the chosen files of one project (a "song"
//! on screen) after another, each with its own Master settings. A song's files are made in a scratch folder and moved into
//! place together at its end, so a song that fails or is cancelled leaves nothing, and one that
//! fails does not stop the rest.

use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, State};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

use super::finder::reveal;
use super::names;
use super::project;
use super::publish::{publish, withdraw};
use crate::engine::{Engine, EngineError};
use crate::scratch::{Records, Scratch};
use crate::separate::commands::{project_dir, TauriSink};
use crate::separate::errors::{SepError, CANCELLED};
use crate::separate::progress::Throttle;
use crate::separate::queue::Queues;
use crate::separate::run::JobControl;
use crate::separate::service::{JobSink, Progress, Registry};

/// For one file of one song. A 30-minute song takes minutes at worst; this is for a stuck engine.
const RENDER_TIMEOUT: Duration = Duration::from_secs(900);
/// Where a song's exports and all its manifests go, in its project.
pub(crate) const FOLDER: &str = "renders/exports";
/// What the names of the manifests end in.
pub(crate) const MANIFEST: &str = ".export-manifest.json";

/// What can be exported of a song.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// "Finished song": 24-bit.
    Master,
    /// The finished song once more, as a 320 kbps MP3 made of its WAV. Never without it.
    Mp3,
    /// "Mix without mastering": 32-bit float.
    Mix,
    /// "Stems from your mix": a folder with a 32-bit float file per track that is heard.
    Stems,
}

impl Kind {
    // The MP3 comes after the file it is made of.
    const ALL: [Self; 4] = [Self::Master, Self::Mp3, Self::Mix, Self::Stems];

    fn method(self) -> &'static str {
        match self {
            Self::Master => "render.master",
            Self::Mp3 => "render.mp3",
            Self::Mix => "render.mix",
            Self::Stems => "render.stems",
        }
    }

    fn phase(self) -> &'static str {
        match self {
            Self::Master => "mastering",
            Self::Mp3 => "mp3",
            Self::Mix => "mixing",
            Self::Stems => "stems",
        }
    }

    /// Follows the song's name in the file's.
    fn ending(self) -> &'static str {
        match self {
            Self::Master | Self::Mp3 => "",
            Self::Mix => " (Mix)",
            Self::Stems => " (Stems)",
        }
    }

    /// Whether it is a folder of files, not one file.
    fn is_folder(self) -> bool {
        self == Self::Stems
    }

    /// Its name in the scratch folder.
    fn draft(self) -> &'static str {
        match self {
            Self::Master => "master.wav",
            Self::Mp3 => "master.mp3",
            Self::Mix => "mix.wav",
            Self::Stems => "stems",
        }
    }

    fn extension(self) -> &'static str {
        match self {
            Self::Master | Self::Mix => ".wav",
            Self::Mp3 => ".mp3",
            Self::Stems => "",
        }
    }

    fn format(self) -> &'static str {
        match self {
            Self::Master => "pcm24",
            Self::Mp3 => "mp3",
            Self::Mix | Self::Stems => "float32",
        }
    }

    /// About how long it takes next to the others.
    fn weight(self) -> f64 {
        match self {
            Self::Master => 4.0,
            Self::Mp3 | Self::Mix | Self::Stems => 1.0,
        }
    }
}

/// `settings` of `export_songs`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    pub files: Vec<Kind>,
    pub sample_rate: u32,
    /// Where the audio goes; without it, each song's own exports folder.
    #[serde(default)]
    pub folder: Option<PathBuf>,
}

impl Settings {
    /// The settings with each kind once and the folder's real path.
    ///
    /// # Errors
    /// A user-facing message when they cannot be used.
    pub fn checked(mut self) -> Result<Self, String> {
        self.files = Kind::ALL
            .into_iter()
            .filter(|kind| self.files.contains(kind))
            .collect();
        if self.files.is_empty() {
            return Err("Choose at least one file to export.".into());
        }
        if self.files.contains(&Kind::Mp3) && !self.files.contains(&Kind::Master) {
            return Err("An MP3 is made of the finished song: choose that too.".into());
        }
        if ![44_100, 48_000].contains(&self.sample_rate) {
            return Err("A song is exported at 44.1 or 48 kHz.".into());
        }
        if let Some(folder) = &self.folder {
            let real = folder.canonicalize().ok().filter(|f| f.is_dir());
            self.folder = Some(real.ok_or("That folder no longer exists.")?);
        }
        Ok(self)
    }
}

/// The files that exports wrote since the app started: what "Show in Finder" may show, wherever
/// it is.
#[derive(Default)]
pub struct Exported(Mutex<HashSet<PathBuf>>);

impl Exported {
    fn add(&self, made: &[PathBuf]) {
        let mut all = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        all.extend(made.iter().cloned());
    }

    /// `path`, when an export wrote it and it is still there.
    ///
    /// # Errors
    /// A user-facing message for anything else.
    pub fn find(&self, path: &Path) -> Result<PathBuf, String> {
        let all = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let made = all.get(path).ok_or("That is not an exported file.")?;
        if made.symlink_metadata().is_ok() {
            Ok(made.clone())
        } else {
            Err("That file is no longer there.".into())
        }
    }
}

/// One project of the queue: its id, and its folder when there is one.
pub type Queued = (String, Result<PathBuf, String>);

/// What an export job works with.
pub struct Job<'a> {
    pub id: &'a str,
    pub engine: &'a Engine,
    pub queues: &'a Queues,
    pub control: &'a JobControl,
    pub sink: &'a Arc<dyn JobSink>,
    pub exported: &'a Exported,
    pub records: &'a Records,
}

fn failed(message: impl Into<String>) -> SepError {
    SepError::new("E_EXPORT_FAILED", message, true)
}

fn cancelled() -> SepError {
    SepError::new(CANCELLED, "Export cancelled.", true)
}

fn not_written(e: &io::Error) -> SepError {
    failed(match e.kind() {
        io::ErrorKind::PermissionDenied | io::ErrorKind::ReadOnlyFilesystem => {
            "That folder cannot be written to.".to_owned()
        }
        io::ErrorKind::StorageFull => "There is not enough space on the disk.".to_owned(),
        io::ErrorKind::NotFound => "The folder is no longer there.".to_owned(),
        _ => format!("The files could not be written: {e}"),
    })
}

fn engine_err(err: EngineError) -> SepError {
    match err {
        EngineError::Cancelled => cancelled(),
        EngineError::Rpc { message, .. } if message.contains("No space left") => {
            failed("There is not enough space on the disk.")
        }
        EngineError::Rpc { message, .. } => failed(message),
        other => failed(format!("The engine stopped: {other}.")),
    }
}

/// A finished file or folder in the scratch folder, and where it goes.
struct Made {
    kind: Kind,
    from: PathBuf,
    /// `lufsI` and `truePeakDbtp`, measured in the file; null for the stems.
    levels: Value,
    /// The stems' file names, by track.
    stems: Vec<Value>,
}

impl Made {
    /// A single file, with what was read in it.
    fn measured(kind: Kind, from: PathBuf, found: &Value) -> Self {
        let levels = json!({ "lufsI": found["lufsI"], "truePeakDbtp": found["truePeakDbtp"] });
        Self {
            kind,
            from,
            levels,
            stems: Vec::new(),
        }
    }
}

impl Job<'_> {
    /// Exports `projects` and reports `{ songs, cancelled }` to the sink: `songs` has every one
    /// that was exported or failed, in order.
    pub fn run(&self, projects: &[Queued], settings: &Settings) {
        let mut results = Vec::new();
        let mut stopped = false;
        for (i, (id, dir)) in projects.iter().enumerate() {
            let result = dir
                .clone()
                .map_err(failed)
                .and_then(|dir| self.export(&dir, settings, (i, projects.len())));
            match result {
                Err(e) if e.code == CANCELLED => {
                    stopped = true;
                    break;
                }
                Ok(done) => results.push(json!({
                    "projectId": id, "files": done.0, "manifest": done.1, "error": null,
                })),
                Err(e) => results.push(json!({
                    "projectId": id, "files": [], "manifest": null,
                    "error": { "code": e.code, "message": e.message },
                })),
            }
        }
        let result = json!({ "songs": results, "cancelled": stopped });
        self.sink.done(self.id, &result);
    }

    /// One project, whole or not at all: its `files` and its manifest.
    fn export(
        &self,
        dir: &Path,
        settings: &Settings,
        place: (usize, usize),
    ) -> Result<(Vec<Value>, PathBuf), SepError> {
        let _slot = self
            .queues
            .engine
            .acquire(self.control.flag())
            .ok_or_else(cancelled)?;
        let mut doc = project::read(dir).map_err(failed)?;
        if let Some(why) = project::problem(dir, &doc) {
            return Err(SepError::new(
                "E_EXPORT_NOT_READY",
                format!("{why}."),
                false,
            ));
        }
        // The engine gets the very settings that the manifest lists.
        doc["master"] = project::master(&doc);

        let exports = dir.join(FOLDER);
        fs::create_dir_all(&exports).map_err(|e| not_written(&e))?;
        let exports = exports.canonicalize().map_err(|e| not_written(&e))?;
        let folder = settings.folder.as_deref().unwrap_or(&exports);
        let scratch = Scratch::new(self.records, folder).map_err(|e| not_written(&e))?;

        let total: f64 = settings.files.iter().map(|k| k.weight()).sum();
        let mut before = 0.0;
        let mut made = Vec::new();
        for &kind in &settings.files {
            let part = Part {
                project_id: project_id(dir),
                phase: kind.phase(),
                start: (place.0 as f64 + before / total) / place.1 as f64,
                share: kind.weight() / total / place.1 as f64,
            };
            made.push(self.make(kind, dir, &doc, settings.sample_rate, &scratch, part)?);
            before += kind.weight();
        }
        // From here on it takes no time, and a cancel is too late.
        if self.control.is_cancelled() {
            return Err(cancelled());
        }
        let mut placed = Vec::new();
        let result = place_all(
            &made,
            &doc,
            dir,
            settings,
            folder,
            &exports,
            self.records,
            &mut placed,
        );
        match &result {
            Ok(_) => self.exported.add(&placed),
            Err(_) => placed.iter().for_each(|path| withdraw(path)),
        }
        result.map_err(|e| not_written(&e))
    }

    fn call(&self, method: &str, params: Value, part: &Part) -> Result<Value, SepError> {
        let (sink, id, part) = (Arc::clone(self.sink), self.id.to_owned(), part.clone());
        let throttle = Mutex::new(Throttle::default());
        let report = move |fraction: f64| {
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
            let pct = ((part.start + part.share * fraction.clamp(0.0, 1.0)) * 100.0) as u32;
            if throttle.lock().unwrap().admit(Instant::now(), pct) {
                sink.progress(&Progress {
                    job_id: id.clone(),
                    kind: "export",
                    phase: part.phase,
                    pct,
                    eta_sec: None,
                    project_id: Some(part.project_id.clone()),
                });
            }
        };
        self.engine
            .call_cancellable(
                method,
                params,
                RENDER_TIMEOUT,
                Arc::new(move |p| {
                    if let Some(fraction) = p["fraction"].as_f64() {
                        report(fraction);
                    }
                }),
                self.control.flag(),
                // A killed engine's files are all in the scratch folder.
                || || (),
            )
            .map_err(engine_err)
    }

    /// Has the engine write one kind of file into the scratch folder.
    fn make(
        &self,
        kind: Kind,
        dir: &Path,
        doc: &Value,
        rate: u32,
        scratch: &Scratch,
        part: Part,
    ) -> Result<Made, SepError> {
        let from = scratch.path().join(kind.draft());
        let to = if kind.is_folder() { "outDir" } else { "out" };
        if kind == Kind::Mp3 {
            let wav = scratch.path().join(Kind::Master.draft());
            let params = json!({ "wav": wav, "out": from, "tags": doc["export"] });
            // Measured by the engine, in the MP3 as it decodes.
            let found = self.call(kind.method(), params, &part)?;
            return Ok(Made::measured(kind, from, &found));
        }
        let mut params = json!({
            "doc": doc, "projectDir": dir, "sampleRate": rate, "tags": doc["export"],
        });
        params[to] = json!(from);
        let written = self.call(kind.method(), params, &part)?;
        if kind.is_folder() {
            let stems = name_stems(&written, doc, &from).map_err(|e| not_written(&e))?;
            let levels = json!({ "lufsI": null, "truePeakDbtp": null });
            return Ok(Made {
                kind,
                from,
                levels,
                stems,
            });
        }
        // What is in the file, not what was meant to be.
        let part = Part {
            start: part.start + part.share,
            share: 0.0,
            ..part
        };
        let found = self.call("analyze.loudness", json!({ "wav": from }), &part)?;
        Ok(Made::measured(kind, from, &found))
    }
}

/// A call's part of the whole job, 0 to 1.
#[derive(Clone)]
struct Part {
    project_id: String,
    phase: &'static str,
    start: f64,
    share: f64,
}

fn project_id(dir: &Path) -> String {
    crate::project::folder_name(dir)
}

/// The engine numbers the stems; here they get their tracks' names.
fn name_stems(written: &Value, doc: &Value, folder: &Path) -> io::Result<Vec<Value>> {
    // Out of the way first, so that a track named "2" cannot meet the engine's `2.wav`.
    let numbered = folder.with_extension("numbered");
    fs::rename(folder, &numbered)?;
    fs::create_dir(folder)?;
    let heard = project::heard(doc);
    let mut stems = Vec::new();
    for file in written["files"].as_array().into_iter().flatten() {
        let track = heard.iter().find(|t| t["id"] == file["trackId"]);
        let name = track
            .and_then(|t| t["name"].as_str())
            .and_then(names::clean)
            .unwrap_or_else(|| "Track".to_owned());
        let from = Path::new(file["path"].as_str().unwrap_or_default());
        let from = numbered.join(from.file_name().unwrap_or_default());
        let to = publish(&from, folder, &name, ".wav")?;
        stems.push(json!({ "trackId": file["trackId"], "file": file_name(&to) }));
    }
    fs::remove_dir(&numbered)?;
    Ok(stems)
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// Moves a song's files to where they go and writes its manifest. `placed` gets each new path at
/// once, for undoing it all when a later one fails.
#[allow(clippy::too_many_arguments)]
fn place_all(
    made: &[Made],
    doc: &Value,
    dir: &Path,
    settings: &Settings,
    folder: &Path,
    exports: &Path,
    records: &Records,
    placed: &mut Vec<PathBuf>,
) -> io::Result<(Vec<Value>, PathBuf)> {
    let name = names::of(doc);
    let mut files = Vec::new();
    for one in made {
        let base = format!("{name}{}", one.kind.ending());
        let path = publish(&one.from, folder, &base, one.kind.extension())?;
        placed.push(path.clone());
        let mut file = json!({
            "kind": one.kind, "name": file_name(&path), "path": path,
            "format": one.kind.format(),
            "lufsI": one.levels["lufsI"], "truePeakDbtp": one.levels["truePeakDbtp"],
        });
        if one.kind.is_folder() {
            file["stems"] = json!(one.stems);
        }
        files.push(file);
    }
    let scratch = Scratch::new(records, exports)?;
    let draft = scratch.path().join("manifest");
    let manifest = manifest(doc, dir, settings, folder, &files);
    fs::write(&draft, serde_json::to_vec_pretty(&manifest)?)?;
    let manifest = publish(&draft, exports, &name, MANIFEST)?;
    placed.push(manifest.clone());
    Ok((files, manifest))
}

/// The local record of an export (§4.7.5). It stays in the project and is never in the audio.
fn manifest(doc: &Value, dir: &Path, settings: &Settings, folder: &Path, files: &[Value]) -> Value {
    // What separated the stems, from the record next to them.
    let tracks = doc["tracks"].as_array().into_iter().flatten();
    let record: Option<Value> = tracks
        .filter(|t| t["kind"] == "stem")
        .filter_map(|t| dir.join(t["file"].as_str()?).parent().map(Path::to_owned))
        .find_map(|stems| fs::read(stems.join("separation.json")).ok())
        .and_then(|bytes| serde_json::from_slice(&bytes).ok());
    let model = &doc["separation"]["model"];
    json!({
        "schemaVersion": 1,
        "createdAt": OffsetDateTime::now_utc().format(&Rfc3339).unwrap_or_default(),
        "project": { "id": doc["id"], "name": doc["name"] },
        "sourceSha256": doc["source"]["sha256"],
        "demucs": {
            "model": model,
            "version": record.map_or(Value::Null, |r| r["demucsVersion"].clone()),
        },
        "tags": doc["export"],
        "sampleRate": settings.sample_rate,
        "master": doc["master"],
        "folder": folder,
        "files": files,
    })
}

/// Exports the chosen files of each song, one song after another. Progress (`kind: "export"`,
/// with the `projectId` it is at) and the outcome arrive as `job://*` events; `job_cancel` drops
/// the song it is at and those after it.
///
/// # Errors
/// A user-facing message when there is no song, or `settings` cannot be used.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn export_songs(
    app: AppHandle,
    engine: State<'_, Arc<Engine>>,
    queues: State<'_, Arc<Queues>>,
    registry: State<'_, Arc<Registry>>,
    exported: State<'_, Arc<Exported>>,
    records: State<'_, Records>,
    project_ids: Vec<String>,
    settings: Settings,
) -> Result<Value, String> {
    let settings = settings.checked()?;
    if project_ids.is_empty() {
        return Err("Choose a song to export.".into());
    }
    let (id, control) = registry.register("export", &project_ids);
    let projects: Vec<Queued> = project_ids
        .into_iter()
        .map(|id| {
            let dir = project_dir(&id);
            (id, dir)
        })
        .collect();
    let reply = json!({ "jobId": id });
    let records = records.inner().clone();
    let (engine, queues, registry, exported) = (
        Arc::clone(&engine),
        Arc::clone(&queues),
        Arc::clone(&registry),
        Arc::clone(&exported),
    );
    thread::spawn(move || {
        let sink: Arc<dyn JobSink> = Arc::new(TauriSink(app));
        let job = Job {
            id: &id,
            engine: &engine,
            queues: &queues,
            control: &control,
            sink: &sink,
            exported: &exported,
            records: &records,
        };
        job.run(&projects, &settings);
        registry.finish(&id);
    });
    Ok(reply)
}

/// Shows an exported file, or the folder of the stems, in Finder: only what an export wrote since
/// the app started.
///
/// # Errors
/// A user-facing message for anything else, or when Finder cannot be opened.
#[tauri::command]
pub fn export_reveal(exported: State<'_, Arc<Exported>>, path: PathBuf) -> Result<(), String> {
    reveal(&exported.find(&path)?)
}
