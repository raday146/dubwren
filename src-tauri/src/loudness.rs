//! The loudness lane's data (SPEC.md §4.4.7): the short-term loudness curve of the project's
//! conformed source, computed by the engine (`analyze.loudnessCurve`) into the project's cache.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use serde_json::json;

use crate::engine::{engine_message, Engine};
use crate::separate::commands::project_dir;
use crate::separate::store;

/// One streaming pass over the whole file, as import measures it.
const CURVE_TIMEOUT: Duration = Duration::from_secs(120);

const CACHE: &str = "cache/loudness";

/// The curve's file (little-endian float32 LUFS, one value per hop) and how to read it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoudnessCurve {
    pub file: PathBuf,
    pub hop_ms: u32,
    pub window_ms: u32,
}

/// The curve of `source.44k1.wav`, in `<project>/cache/loudness/`. The conformed source never
/// changes, so a curve written after it is reused.
///
/// # Errors
/// A user-facing message when the project has no conformed source or the engine cannot read it.
pub fn source_curve(engine: &Engine, project_dir: &Path) -> Result<LoudnessCurve, String> {
    let wav = store::conformed_source(project_dir);
    let modified = |path: &Path| std::fs::metadata(path).and_then(|m| m.modified());
    let Ok(wav_modified) = modified(&wav) else {
        return Err("This project has no conformed source.".into());
    };
    let out_dir = project_dir.join(CACHE);
    let kept = out_dir.join("source.44k1.loudness.f32");
    if modified(&kept).is_ok_and(|at| at >= wav_modified) {
        return Ok(LoudnessCurve {
            file: kept,
            hop_ms: 100,
            window_ms: 3000,
        });
    }
    let result = engine
        .call_with_timeout(
            "analyze.loudnessCurve",
            json!({ "wav": wav, "outDir": out_dir }),
            CURVE_TIMEOUT,
        )
        .map_err(engine_message)?;
    let number = |key: &str| {
        result[key]
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .ok_or_else(|| format!("The engine's loudness reply has no `{key}`."))
    };
    Ok(LoudnessCurve {
        file: result["file"]
            .as_str()
            .ok_or("The engine's loudness reply has no `file`.")?
            .into(),
        hop_ms: number("hopMs")?,
        window_ms: number("windowMs")?,
    })
}

/// The loudness lane's curve, for the Mix screen (SPEC §4.4.7).
///
/// # Errors
/// A user-facing message (see [`source_curve`]).
#[tauri::command]
pub async fn loudness_curve(
    engine: tauri::State<'_, Arc<Engine>>,
    project_id: String,
) -> Result<LoudnessCurve, String> {
    let project = project_dir(&project_id)?;
    let engine = Arc::clone(&engine);
    tauri::async_runtime::spawn_blocking(move || source_curve(&engine, &project))
        .await
        .map_err(|e| e.to_string())?
}
