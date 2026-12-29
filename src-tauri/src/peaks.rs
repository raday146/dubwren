//! A waveform's data (SPEC.md §4.4.5): a WAV and the engine's precomputed peak files for it, so
//! the UI can draw without decoding audio.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};

use crate::engine::{engine_message, Engine};

/// Zoom levels in samples per pixel (SPEC.md §4.4.5).
const LEVELS: [u32; 3] = [256, 1024, COARSEST];
pub(crate) const COARSEST: u32 = 4096;

/// A 30-minute stem is one streaming pass over about 600 MB.
const PEAKS_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PeakLevel {
    pub spp: u32,
    pub path: PathBuf,
}

/// A WAV (a source loop or a stem) and its peak files, which hold, per channel, `[min, max]`
/// Float32 LE pairs.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackFile {
    pub name: String,
    pub wav: PathBuf,
    pub channels: u32,
    pub frames: u64,
    pub sample_rate: u32,
    pub peaks: Vec<PeakLevel>,
}

fn field(result: &Value, key: &str) -> Result<u64, String> {
    result[key]
        .as_u64()
        .ok_or_else(|| format!("The engine's peaks reply has no `{key}`."))
}

pub(crate) fn track(
    engine: &Engine,
    name: &str,
    wav: PathBuf,
    out_dir: &Path,
) -> Result<TrackFile, String> {
    let params = json!({ "wav": wav, "outDir": out_dir, "levels": LEVELS });
    let result = engine
        .call_with_timeout("peaks.build", params, PEAKS_TIMEOUT)
        .map_err(engine_message)?;
    let files = result["files"].as_array().map_or(&[][..], Vec::as_slice);
    let peaks = LEVELS
        .iter()
        .zip(files)
        .filter_map(|(spp, file)| {
            Some(PeakLevel {
                spp: *spp,
                path: file.as_str()?.into(),
            })
        })
        .collect::<Vec<_>>();
    if peaks.len() != LEVELS.len() {
        return Err("The engine returned too few peak files.".into());
    }
    Ok(TrackFile {
        name: name.to_owned(),
        wav,
        channels: u32::try_from(field(&result, "channels")?).map_err(|e| e.to_string())?,
        frames: field(&result, "frames")?,
        sample_rate: u32::try_from(field(&result, "sampleRate")?).map_err(|e| e.to_string())?,
        peaks,
    })
}
