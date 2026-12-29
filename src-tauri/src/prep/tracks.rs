//! The Split screen's track rows (SPEC §4.8.8): each output of the Prep Preset as a stem track
//! with its raw file, its prepped file once there is one, and a peak summary of each so the UI
//! draws either side without decoding audio.

use std::fs;
use std::path::{Component, Path, PathBuf};

use serde::Serialize;
use serde_json::Value;

use super::state::{OutputRef, PrepState};
use crate::engine::Engine;
use crate::peaks::{track, TrackFile};

/// One row of the stem list.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepTrack {
    /// `no_drums`, `drums.guide`: what `prep_set_variant` takes.
    pub id: String,
    pub name: String,
    /// `main` or `guide`.
    pub role: String,
    /// `Some("guide")` for a guide output; shown next to the name.
    pub label: Option<&'static str>,
    /// Guides come in muted (§4.8.8).
    pub muted: bool,
    /// `raw` or `prepped`: which file plays.
    pub variant: String,
    pub raw: TrackFile,
    pub prepped: Option<TrackFile>,
    /// For the matched-loudness A/B (§4.8.8).
    pub lufs_i: Loudness,
}

/// Integrated loudness of a track's two files, in LUFS. `None` for silence, and for a prep made
/// before `prep.json` held it.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Loudness {
    pub raw: Option<f64>,
    pub prepped: Option<f64>,
}

/// The `files` entry of `prep.json` for `prepped`, which lies beside it:
/// `{ file, lufsI, raw: { file, lufsI } }`, or only the name in an older one.
fn loudness(prepped: Option<&Path>) -> Loudness {
    let found = prepped.and_then(|file| {
        let bytes = fs::read(file.parent()?.join("prep.json")).ok()?;
        let meta: Value = serde_json::from_slice(&bytes).ok()?;
        let name = file.file_name()?.to_str()?;
        let entry = meta["files"]
            .as_array()?
            .iter()
            .find(|e| e["file"] == name)?;
        Some(Loudness {
            raw: entry["raw"]["lufsI"].as_f64(),
            prepped: entry["lufsI"].as_f64(),
        })
    });
    found.unwrap_or_default()
}

/// `cache/peaks/<stems folder>[/derived | /prep/<folder>]`, so equal file names in different
/// folders never share peak files.
fn peaks_dir(project: &Path, file: &Path) -> PathBuf {
    let mut dir = project.join("cache/peaks");
    let parts: Vec<_> = file.components().collect();
    for part in parts.iter().skip(1).take(parts.len().saturating_sub(2)) {
        if let Component::Normal(name) = part {
            dir.push(name);
        }
    }
    dir
}

fn side(engine: &Engine, project: &Path, name: &str, file: &str) -> Result<TrackFile, String> {
    track(
        engine,
        name,
        project.join(file),
        &peaks_dir(project, Path::new(file)),
    )
}

/// Rows for every output whose raw file exists yet (a derived stem appears once derived).
///
/// # Errors
/// A user-facing message when a file cannot be read.
pub fn rows(engine: &Engine, project: &Path, state: &PrepState) -> Result<Vec<PrepTrack>, String> {
    let mut out = Vec::new();
    for output in &state.outputs {
        if !project.join(&output.raw).is_file() {
            continue;
        }
        out.push(row(engine, project, state, output)?);
    }
    Ok(out)
}

fn row(
    engine: &Engine,
    project: &Path,
    state: &PrepState,
    output: &OutputRef,
) -> Result<PrepTrack, String> {
    let guide = output.role == "guide";
    let prepped = match &output.prepped {
        Some(file) => Some(side(engine, project, &output.stem, file)?),
        None => None,
    };
    Ok(PrepTrack {
        id: output.track_id(),
        name: output.stem.clone(),
        role: output.role.clone(),
        label: guide.then_some("guide"),
        muted: guide,
        variant: state.variant_of(output).to_owned(),
        raw: side(engine, project, &output.stem, &output.raw)?,
        lufs_i: loudness(prepped.as_ref().map(|p| p.wav.as_path())),
        prepped,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::Tmp;

    /// A prep folder whose `prep.json` lists `files`.
    fn prepped(files: &str) -> Tmp {
        let t = Tmp::new("prep-loudness");
        std::fs::write(t.0.join("prep.json"), format!(r#"{{"files":{files}}}"#)).unwrap();
        t
    }

    #[test]
    fn loudness_of_both_sides_comes_from_prep_json() {
        let t = prepped(
            r#"[{"file":"bass.wav","lufsI":-20.0,"raw":{"file":"bass.wav","lufsI":-19.0}},
                {"file":"drums.guide.wav","lufsI":null,"raw":{"file":"drums.wav","lufsI":-9.5}}]"#,
        );
        let of = |name: &str| loudness(Some(&t.0.join(name)));
        assert_eq!(
            of("bass.wav"),
            Loudness {
                raw: Some(-19.0),
                prepped: Some(-20.0)
            }
        );
        // `null` is silence.
        assert_eq!(
            of("drums.guide.wav"),
            Loudness {
                raw: Some(-9.5),
                prepped: None
            }
        );
        assert_eq!(of("vocals.wav"), Loudness::default());
    }

    #[test]
    fn a_prep_json_from_before_loudness_has_none() {
        let t = prepped(r#"["bass.wav"]"#);
        assert_eq!(loudness(Some(&t.0.join("bass.wav"))), Loudness::default());
        assert_eq!(
            loudness(Some(&t.0.join("gone/bass.wav"))),
            Loudness::default()
        );
        assert_eq!(loudness(None), Loudness::default());
    }

    #[test]
    fn peaks_of_each_folder_stay_apart() {
        let p = Path::new("/proj");
        let dir = |f: &str| peaks_dir(p, Path::new(f));
        assert_eq!(
            dir("stems/htdemucs-ab/drums.wav"),
            Path::new("/proj/cache/peaks/htdemucs-ab")
        );
        assert_eq!(
            dir("stems/htdemucs-ab/derived/no_drums.minus.wav"),
            Path::new("/proj/cache/peaks/htdemucs-ab/derived")
        );
        assert_eq!(
            dir("stems/htdemucs-ab/prep/p@1.0.0-12345678/no_drums.wav"),
            Path::new("/proj/cache/peaks/htdemucs-ab/prep/p@1.0.0-12345678")
        );
    }
}
