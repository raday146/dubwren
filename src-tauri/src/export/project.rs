//! What a song's `ProjectDocument` says about its export (SPEC §4.7.5), read only: the master
//! settings it is finished with, and why it cannot be exported.

use std::path::Path;
use std::sync::LazyLock;

use serde_json::{json, Value};

use crate::project as document;

/// The Master Presets, the file the engine and the UI read too.
static PRESETS: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../contracts/master-presets.json"))
        .expect("the committed presets are JSON")
});

/// The full settings a song is mastered with: its own, or, when it was never mastered (`null`),
/// the newest version of the default sound at the default loudness (§4.7.2).
#[must_use]
pub fn master(doc: &Value) -> Value {
    if doc["master"].is_object() {
        return doc["master"].clone();
    }
    let default = &PRESETS["default"];
    let id = default["presetId"].as_str().unwrap_or_default();
    let newest = PRESETS["presets"][id]
        .as_array()
        .and_then(|versions| versions.last())
        .expect("the default sound has a version");
    let mut chain = newest["settings"].clone();
    chain["presetId"] = default["presetId"].clone();
    chain["presetVersion"] = newest["version"].clone();
    chain["loudnessTarget"] = default["loudnessTarget"].clone();
    chain
}

/// The song in `dir` as it is saved, in the current schema version. A song from before there were
/// documents is built. Nothing is written.
///
/// # Errors
/// A user-facing message when it cannot be read.
pub fn read(dir: &Path) -> Result<Value, String> {
    let mut doc = match document::read(dir)? {
        Some(doc) => document::migrated(doc),
        None => document::build(dir)?,
    };
    doc["id"] = json!(document::folder_name(dir));
    Ok(doc)
}

/// The tracks that are in the mix (§4.4.3): with any solo only those, otherwise the unmuted ones.
pub fn heard(doc: &Value) -> Vec<&Value> {
    let tracks = || doc["tracks"].as_array().into_iter().flatten();
    let soloed: Vec<_> = tracks().filter(|t| t["solo"] == true).collect();
    if soloed.is_empty() {
        tracks().filter(|t| t["mute"] != true).collect()
    } else {
        soloed
    }
}

/// Why the song cannot be exported, worded for the user; `None` when it can.
#[must_use]
pub fn problem(dir: &Path, doc: &Value) -> Option<String> {
    let mut tracks = doc["tracks"].as_array().into_iter().flatten();
    if !tracks.any(|t| t["kind"] == "stem") {
        return Some("Not split yet".to_owned());
    }
    let heard = heard(doc);
    if heard.is_empty() {
        return Some("Every track is muted".to_owned());
    }
    // The stems count when they are muted too: they give the song its length.
    let stems = doc["tracks"].as_array().into_iter().flatten();
    let missing = stems
        .filter(|t| t["kind"] == "stem")
        .chain(heard)
        .filter_map(|t| {
            let prepped = &t["preppedFile"];
            let file = if t["variant"] == "prepped" && prepped.is_string() {
                prepped
            } else {
                &t["file"]
            };
            file.as_str()
        })
        .find(|file| !dir.join(file).is_file())?;
    let name = missing.rsplit('/').next().unwrap_or(missing);
    Some(format!("{name} is missing"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::Tmp;
    use std::fs;

    #[test]
    fn a_song_that_was_never_mastered_has_the_complete_warm_settings() {
        let chain = master(&json!({ "master": null }));
        assert_eq!(chain["presetId"], "warm");
        assert_eq!(chain["loudnessTarget"], -14);
        assert!(chain["presetVersion"].is_string());
        for module in ["saturation", "wowFlutter", "stereo", "gainDrift", "limiter"] {
            assert!(chain[module].is_object(), "{module}");
        }
        assert!(chain["stereo"]["consoleTolerance"].is_object());
        assert!(chain["inputTrimDb"].is_number());
        let own = json!({ "master": { "presetId": "safe" } });
        assert_eq!(master(&own), own["master"]);
    }

    #[test]
    fn a_song_that_cannot_be_exported_says_why() {
        let t = Tmp::new("export-problem");
        fs::write(t.0.join("a.wav"), "").unwrap();
        let stem = |file: &str, mute: bool| json!({ "kind": "stem", "file": file, "variant": "raw", "mute": mute, "solo": false });
        let why = |tracks: Value| problem(&t.0, &json!({ "tracks": tracks }));
        assert_eq!(why(json!([])).as_deref(), Some("Not split yet"));
        assert_eq!(why(json!([stem("a.wav", false)])), None);
        assert_eq!(
            why(json!([stem("a.wav", true)])).as_deref(),
            Some("Every track is muted")
        );
        assert_eq!(
            why(json!([stem("a.wav", false), stem("stems/b.wav", true)])).as_deref(),
            Some("b.wav is missing")
        );
        let mut prepped = stem("a.wav", false);
        prepped["variant"] = json!("prepped");
        prepped["preppedFile"] = json!("prep/a.wav");
        assert_eq!(why(json!([prepped])).as_deref(), Some("a.wav is missing"));
    }
}
