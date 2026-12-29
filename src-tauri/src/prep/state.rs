//! What the last prep run produced and which side of each track's Raw / Prep toggle plays
//! (SPEC §4.8.8). It is the prep part of the project's `ProjectDocument` (`prep` and the stem
//! tracks); [`PrepState`] is the view of it the prep job, the rows and the export work with.
//! Projects prepped before there were documents have it in `prep-state.json`.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::hybrid_bus::{duck_no_drums, forget_in_bus, NO_DRUMS};
use crate::project;
use crate::splitter;

const LEGACY_FILE: &str = "prep-state.json";

/// `AppliedPrep` of §4.8.8.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppliedPrep {
    pub preset_id: String,
    pub preset_version: String,
    pub preset_hash: String,
    pub params: Value,
    pub quality: String,
}

/// One output of the Prep Preset: a stem track with its unprocessed file and, once prepped, its
/// prepped file. Paths are relative to the project folder.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OutputRef {
    pub stem: String,
    /// `main` or `guide`.
    pub role: String,
    pub raw: String,
    pub prepped: Option<String>,
}

impl OutputRef {
    /// `no_drums`, or `drums.guide` for a guide (a stem can be both main and guide).
    #[must_use]
    pub fn track_id(&self) -> String {
        if self.role == "guide" {
            format!("{}.guide", self.stem)
        } else {
            self.stem.clone()
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepState {
    pub schema_version: u32,
    pub applied: AppliedPrep,
    pub outputs: Vec<OutputRef>,
    /// Track id -> `raw` | `prepped`. A track not listed plays prepped when it has a prepped file.
    #[serde(default)]
    pub variants: BTreeMap<String, String>,
}

impl PrepState {
    #[must_use]
    pub fn new(applied: AppliedPrep, outputs: Vec<OutputRef>) -> Self {
        Self {
            schema_version: 1,
            applied,
            outputs,
            variants: BTreeMap::new(),
        }
    }

    /// The side of the toggle `output` plays.
    #[must_use]
    pub fn variant_of(&self, output: &OutputRef) -> &str {
        match self.variants.get(&output.track_id()) {
            Some(v) if v == "raw" || output.prepped.is_some() => v,
            _ if output.prepped.is_some() => "prepped",
            _ => "raw",
        }
    }
}

/// `prep-state.json`, `None` when absent, unreadable or from a newer app.
pub(crate) fn legacy(project: &Path) -> Option<PrepState> {
    let state: PrepState =
        serde_json::from_slice(&fs::read(project.join(LEGACY_FILE)).ok()?).ok()?;
    (state.schema_version == 1).then_some(state)
}

/// Removes `prep-state.json` once a document holds what it said; one that could not be read stays.
pub(crate) fn forget_legacy(project: &Path) {
    if legacy(project).is_some() {
        let _ = fs::remove_file(project.join(LEGACY_FILE));
    }
}

fn stem_tracks(doc: &Value) -> impl Iterator<Item = &Value> {
    let tracks = doc["tracks"].as_array().into_iter().flatten();
    tracks.filter(|t| t["kind"] == "stem")
}

/// `None` when the document says the project was never prepped.
fn from_document(doc: &Value) -> Option<PrepState> {
    let applied = AppliedPrep::deserialize(&doc["prep"]).ok()?;
    let mut outputs = Vec::new();
    let mut variants = BTreeMap::new();
    for track in stem_tracks(doc) {
        let id = track["id"].as_str()?;
        let (stem, role) = id
            .strip_suffix(".guide")
            .map_or((id, "main"), |stem| (stem, "guide"));
        outputs.push(OutputRef {
            stem: stem.to_owned(),
            role: role.to_owned(),
            raw: track["file"].as_str()?.to_owned(),
            prepped: track["preppedFile"].as_str().map(str::to_owned),
        });
        if let Some(variant) = track["variant"].as_str() {
            variants.insert(id.to_owned(), variant.to_owned());
        }
    }
    Some(PrepState {
        variants,
        ..PrepState::new(applied, outputs)
    })
}

/// A stem track as it enters the mixer: unity gain, flat, centred; a guide muted (§4.8.8).
fn new_track(output: &OutputRef) -> Value {
    let color = match output.stem.as_str() {
        stem @ ("drums" | "bass" | "vocals" | "guitar" | "piano") => stem,
        _ => "other",
    };
    json!({
        "id": output.track_id(),
        "kind": "stem",
        "name": output.stem,
        "color": format!("stem.{color}"),
        "trimDb": 0.0,
        "faderDb": 0.0,
        "pan": 0.0,
        "hpf": { "enabled": false, "freqHz": 20.0 },
        "lpf": { "enabled": false, "freqHz": 20000.0 },
        "mute": output.role == "guide",
        "solo": false,
        "offsetSec": 0.0,
        "loop": { "enabled": false },
    })
}

/// What made the stems, from the `separation.json` of the folder they are in.
fn separation(project: &Path, state: &PrepState) -> Value {
    let record = state.outputs.iter().find_map(|o| {
        let folder: std::path::PathBuf = Path::new(&o.raw).components().take(2).collect();
        let bytes = fs::read(project.join(folder).join("separation.json")).ok()?;
        serde_json::from_slice::<Value>(&bytes).ok()
    });
    match record {
        Some(r) if r["key"].is_string() && r["model"].is_string() => json!({
            "stemsKey": r["key"],
            "model": r["model"],
            "stemCount": splitter::active().stem_count(r["model"].as_str().unwrap_or_default()),
        }),
        _ => Value::Null,
    }
}

/// Puts a prep run into the document: its stem tracks replace the old ones, each keeping the mix
/// settings it had, ahead of the aux layers.
///
/// `ui/src/prep/mixLoss.ts` tells the user beforehand what this takes away: change them together.
pub(crate) fn apply(doc: &mut Value, project: &Path, state: &PrepState) {
    let old: Vec<Value> = doc["tracks"].as_array().cloned().unwrap_or_default();
    let mut tracks: Vec<Value> = state
        .outputs
        .iter()
        .map(|output| {
            let id = output.track_id();
            let mut track = old
                .iter()
                .find(|t| t["id"] == id.as_str() && t.is_object())
                .cloned()
                .unwrap_or_else(|| new_track(output));
            track["file"] = json!(output.raw);
            track["variant"] = json!(state.variant_of(output));
            match &output.prepped {
                Some(file) => track["preppedFile"] = json!(file),
                None => {
                    if let Some(fields) = track.as_object_mut() {
                        fields.remove("preppedFile");
                    }
                }
            }
            track
        })
        .collect();
    for id in old
        .iter()
        .filter(|t| t["kind"] == "stem" && !tracks.iter().any(|new| new["id"] == t["id"]))
        .filter_map(|t| t["id"].as_str())
    {
        forget_in_bus(doc, id);
    }
    let has = |tracks: &[Value]| tracks.iter().any(|t| t["id"] == NO_DRUMS);
    if has(&tracks) && !has(&old) {
        duck_no_drums(doc);
    }
    tracks.extend(old.into_iter().filter(|t| t["kind"] == "aux"));
    doc["tracks"] = json!(tracks);
    doc["prep"] = json!(state.applied);
    doc["separation"] = separation(project, state);
}

/// `None` when the project was never prepped.
///
/// # Errors
/// A damaged document, or one from a newer app (see [`project::read`]).
pub fn load(project: &Path) -> Result<Option<PrepState>, String> {
    Ok(match project::read(project)? {
        Some(doc) => from_document(&doc),
        None => legacy(project),
    })
}

/// Writes the run into the project's document.
///
/// # Errors
/// A user-facing message when the project cannot be written.
pub fn save(project: &Path, state: &PrepState) -> Result<(), String> {
    project::update(project, |doc| {
        apply(doc, project, state);
        Ok(())
    })
}

/// `prep_set_variant`: remembers which file a track plays.
///
/// # Errors
/// A user-facing message when the track is unknown, the variant is not `raw` or `prepped`, or
/// the track has no prepped file.
pub fn set_variant(project: &Path, track_id: &str, variant: &str) -> Result<(), String> {
    if variant != "raw" && variant != "prepped" {
        return Err(format!("Unknown variant `{variant}`."));
    }
    project::update(project, |doc| {
        let track = doc["tracks"]
            .as_array_mut()
            .into_iter()
            .flatten()
            .find(|t| t["kind"] == "stem" && t["id"] == track_id)
            .ok_or_else(|| format!("Unknown track `{track_id}`."))?;
        if variant == "prepped" && !track["preppedFile"].is_string() {
            return Err(format!("`{track_id}` has no prepped file yet."));
        }
        track["variant"] = json!(variant);
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::Tmp;
    use serde_json::json;

    fn output(stem: &str, role: &str, prepped: bool) -> OutputRef {
        OutputRef {
            stem: stem.into(),
            role: role.into(),
            raw: format!("stems/htdemucs-ab/{stem}.wav"),
            prepped: prepped.then(|| format!("stems/htdemucs-ab/prep/p-1/{stem}.wav")),
        }
    }

    fn state() -> PrepState {
        PrepState::new(
            AppliedPrep {
                preset_id: "drum-replace-prep".into(),
                preset_version: "1.0.0".into(),
                preset_hash: "ab".repeat(32),
                params: json!({ "kickRoom": -3.0 }),
                quality: "standard".into(),
            },
            vec![
                output("no_drums", "main", true),
                output("drums", "guide", true),
                output("bass", "main", false),
            ],
        )
    }

    #[test]
    fn a_guide_and_a_main_of_the_same_stem_get_different_track_ids() {
        assert_eq!(output("drums", "main", false).track_id(), "drums");
        assert_eq!(output("drums", "guide", false).track_id(), "drums.guide");
    }

    #[test]
    fn prepped_tracks_default_to_prepped_and_the_rest_to_raw() {
        let s = state();
        let variants: Vec<_> = s.outputs.iter().map(|o| s.variant_of(o)).collect();
        assert_eq!(variants, ["prepped", "prepped", "raw"]);
    }

    /// A folder with the import record every project has.
    fn imported() -> Tmp {
        let t = Tmp::new("prep-state");
        fs::create_dir_all(t.0.join("source")).unwrap();
        fs::write(t.0.join("source/source.json"), r#"{"sha256":"abc"}"#).unwrap();
        t
    }

    #[test]
    fn the_toggle_survives_a_save_and_load() {
        let t = imported();
        save(&t.0, &state()).unwrap();
        set_variant(&t.0, "no_drums", "raw").unwrap();
        let again = load(&t.0).unwrap().unwrap();
        assert_eq!(again.variants["no_drums"], "raw");
        assert_eq!(again.variant_of(&again.outputs[0]), "raw");
        assert_eq!(again.variant_of(&again.outputs[1]), "prepped");
        set_variant(&t.0, "no_drums", "prepped").unwrap();
        assert_eq!(load(&t.0).unwrap().unwrap().variants["no_drums"], "prepped");
    }

    #[test]
    fn nonsense_is_refused_and_changes_nothing() {
        let t = imported();
        assert!(
            set_variant(&t.0, "no_drums", "raw").is_err(),
            "never prepped"
        );
        save(&t.0, &state()).unwrap();
        for (track, variant) in [("no_drums", "loud"), ("vocals", "raw"), ("bass", "prepped")] {
            assert!(
                set_variant(&t.0, track, variant).is_err(),
                "{track} {variant}"
            );
        }
        let untouched = load(&t.0).unwrap().unwrap();
        assert_eq!(untouched.variants["no_drums"], "prepped");
        assert_eq!(untouched.variants["bass"], "raw");
    }

    #[test]
    fn a_newer_document_is_neither_read_nor_overwritten() {
        let t = imported();
        let newer = r#"{"schemaVersion":8}"#;
        fs::write(t.0.join("project.json"), newer).unwrap();
        assert!(load(&t.0).unwrap_err().contains("newer version"));
        assert!(save(&t.0, &state()).is_err());
        assert_eq!(fs::read_to_string(t.0.join("project.json")).unwrap(), newer);
    }

    #[test]
    fn a_new_run_keeps_the_mix_of_the_tracks_that_stay() {
        let t = imported();
        save(&t.0, &state()).unwrap();
        project::update(&t.0, |doc| {
            doc["tracks"][0]["faderDb"] = json!(-9.0);
            doc["tracks"][1]["mute"] = json!(false);
            Ok(())
        })
        .unwrap();

        let mut next = state();
        next.outputs.truncate(2);
        next.outputs.push(output("vocals", "main", false));
        save(&t.0, &next).unwrap();

        let doc = project::read(&t.0).unwrap().unwrap();
        let mix: Vec<_> = doc["tracks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tr| (tr["id"].as_str().unwrap(), &tr["faderDb"], &tr["mute"]))
            .collect();
        assert_eq!(
            mix,
            [
                ("no_drums", &json!(-9.0), &json!(false)),
                ("drums.guide", &json!(0.0), &json!(false)),
                ("vocals", &json!(0.0), &json!(false)),
            ]
        );
    }

    #[test]
    fn a_run_that_drops_a_stem_takes_it_out_of_the_hybrid_bus() {
        let t = imported();
        save(&t.0, &state()).unwrap();
        project::update(&t.0, |doc| {
            doc["hybridBus"] = json!({
                "members": ["no_drums", "bass"], "keyTrackId": null, "duckTargetIds": ["no_drums"],
                "inserts": {}, "room": { "sends": { "no_drums": -18, "bass": -18 } }, "touched": [],
            });
            Ok(())
        })
        .unwrap();

        let mut next = state();
        next.outputs.remove(0);
        save(&t.0, &next).unwrap();

        let bus = &project::read(&t.0).unwrap().unwrap()["hybridBus"];
        assert_eq!(bus["members"], json!(["bass"]));
        assert_eq!(bus["duckTargetIds"], json!([]));
        assert_eq!(bus["room"]["sends"], json!({ "bass": -18 }));
    }

    #[test]
    fn a_run_that_brings_no_drums_back_makes_it_the_duck_target_of_a_bus_without_one() {
        let t = imported();
        let mut without = state();
        without.outputs.remove(0);
        let bus = |members: Value, targets: Value, sends: Value| {
            json!({ "members": members, "keyTrackId": null, "duckTargetIds": targets,
                    "inserts": {}, "room": { "sends": sends }, "touched": [] })
        };
        let rerun = |bus: Value| {
            save(&t.0, &without).unwrap();
            project::update(&t.0, |doc| {
                doc["hybridBus"] = bus;
                Ok(())
            })
            .unwrap();
            save(&t.0, &state()).unwrap();
            save(&t.0, &state()).unwrap(); // the same stems again: nothing is added twice
            project::read(&t.0).unwrap().unwrap()["hybridBus"].clone()
        };

        assert_eq!(
            rerun(bus(json!(["bass"]), json!([]), json!({}))),
            bus(
                json!(["bass", "no_drums"]),
                json!(["no_drums"]),
                json!({ "no_drums": -18 })
            )
        );
        // A bus that ducks something else is the user's.
        let own = bus(json!(["bass"]), json!(["bass"]), json!({}));
        assert_eq!(rerun(own.clone()), own);
        assert!(rerun(Value::Null).is_null());
    }

    #[test]
    fn a_no_drums_taken_out_of_the_bus_stays_out_when_the_stems_are_prepped_again() {
        let t = imported();
        save(&t.0, &state()).unwrap();
        let own = json!({ "members": [], "keyTrackId": null, "duckTargetIds": [], "inserts": {},
                          "room": { "sends": {} }, "touched": [] });
        project::update(&t.0, |doc| {
            doc["hybridBus"] = own.clone();
            Ok(())
        })
        .unwrap();
        save(&t.0, &state()).unwrap();
        assert_eq!(project::read(&t.0).unwrap().unwrap()["hybridBus"], own);
    }
}
