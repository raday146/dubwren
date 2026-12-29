//! The Demucs 4 adapter: everything the app knows about Demucs that runs in the core (§4.3).
//! Its words on screen are in `ui/src/`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use serde::Deserialize;

use super::Splitter;
use crate::separate::errors::SepError;
use crate::separate::plan::{Plan, Request};
use crate::separate::progress::parse_pct;

#[derive(Debug)]
pub struct Demucs;

const STANDARD: &str = "htdemucs";
const HIGH: &str = "htdemucs_ft";
/// Songs made by an older version may have six stems; nothing makes or downloads this model now.
const RETIRED_6S: &str = "htdemucs_6s";

const STEMS_4: &[&str] = &["drums", "bass", "vocals", "other"];
const DEFAULT_OVERLAP: f32 = 0.25;
/// Upstream: Hybrid Transformer models cannot take a longer segment (SPEC §4.3).
const MAX_SEGMENT: u32 = 7;

/// What `scripts/fetch-splitter.sh` puts into the app, with every checksum.
const FILES: &str = include_str!("demucs.json");

#[derive(Deserialize)]
struct Files {
    models: BTreeMap<String, Repo>,
}

#[derive(Deserialize)]
struct Repo {
    repo: String,
    revision: String,
    files: BTreeMap<String, String>,
}

static BUNDLED: LazyLock<Files> =
    LazyLock::new(|| serde_json::from_str(FILES).expect("demucs.json"));

impl Splitter for Demucs {
    fn name(&self) -> &'static str {
        "Demucs"
    }

    fn version(&self) -> &'static str {
        "4.1.0"
    }

    fn interpreter(&self) -> &'static str {
        "python/bin/python3.12"
    }

    fn weights(&self, model: &str) -> Vec<(String, String)> {
        let Some(repo) = BUNDLED.models.get(model) else {
            return Vec::new();
        };
        let cache = format!(
            "models/hub/models--{}/snapshots/{}",
            repo.repo.replace('/', "--"),
            repo.revision
        );
        repo.files
            .iter()
            .map(|(name, sha)| (format!("{cache}/{name}"), sha.clone()))
            .collect()
    }

    fn qualities(&self) -> [&'static str; 2] {
        [STANDARD, HIGH]
    }

    fn stem_count(&self, model: &str) -> u64 {
        if model == RETIRED_6S {
            6
        } else {
            4
        }
    }

    fn plan(&self, request: &Request, binding_is_cpu: bool) -> Result<Plan, String> {
        let model = request.model.clone().unwrap_or_else(|| STANDARD.to_owned());
        let (stems, bag) = match model.as_str() {
            STANDARD => (STEMS_4, 1),
            HIGH => (STEMS_4, 4),
            other => return Err(format!("Unknown separation model {other}.")),
        };
        if usize::from(request.stem_count) != stems.len() {
            return Err(format!(
                "{model} makes {} stems, not {}.",
                stems.len(),
                request.stem_count
            ));
        }
        let adv = request.advanced.clone().unwrap_or_default();
        if adv.overlap.is_some_and(|o| !(0.0..1.0).contains(&o)) {
            return Err("Overlap must be at least 0 and below 1.".into());
        }
        if adv.shifts.is_some_and(|s| s > 20) {
            return Err("Shifts must be 20 or fewer.".into());
        }
        if adv.segment.is_some_and(|s| s == 0 || s > MAX_SEGMENT) {
            return Err(format!(
                "Segment must be between 1 and {MAX_SEGMENT} seconds."
            ));
        }
        if adv.device.as_deref().is_some_and(|d| d != "cpu") {
            return Err("Only the CPU can be forced.".into());
        }
        let flags = format!(
            "float32 clip-mode=none overlap={} shifts={} segment={}",
            adv.overlap.unwrap_or(DEFAULT_OVERLAP),
            adv.shifts.unwrap_or(0),
            adv.segment.map_or("default".to_owned(), |s| s.to_string()),
        );
        Ok(Plan {
            expected_bars: bag * adv.shifts.unwrap_or(0).max(1),
            cpu: binding_is_cpu || adv.device.is_some(),
            overlap: adv.overlap,
            shifts: adv.shifts,
            segment: adv.segment,
            model,
            stems,
            flags,
        })
    }

    fn split_args(&self, plan: &Plan, out_dir: &Path, input: &Path) -> Vec<String> {
        let mut args: Vec<String> = ["-m", "demucs.separate", "-n", &plan.model]
            .map(String::from)
            .to_vec();
        // `--clip-mode none`: the default rescales each stem on its own (Spike S2).
        args.extend(
            [
                "--float32",
                "--clip-mode",
                "none",
                "--filename",
                "{stem}.{ext}",
            ]
            .map(String::from),
        );
        args.push("-o".into());
        args.push(out_dir.to_string_lossy().into_owned());
        if plan.cpu {
            args.extend(["-d", "cpu"].map(String::from));
        }
        if let Some(v) = plan.overlap {
            args.extend(["--overlap".into(), v.to_string()]);
        }
        // Always: unset, Demucs would do one shift at a random offset (apply.py, demucs 4.1.0).
        args.extend(["--shifts".into(), plan.shifts.unwrap_or(0).to_string()]);
        if let Some(v) = plan.segment {
            args.extend(["--segment".into(), v.to_string()]);
        }
        args.push(input.to_string_lossy().into_owned());
        args
    }

    fn env_vars(&self, models_dir: Option<&Path>) -> Vec<(String, String)> {
        // The last two: Python never writes into the signed app, nor imports from where it runs.
        let mut env: Vec<(String, String)> = [
            "PYTORCH_ENABLE_MPS_FALLBACK",
            "PYTHONDONTWRITEBYTECODE",
            "PYTHONSAFEPATH",
        ]
        .map(|name| (name.to_owned(), "1".to_owned()))
        .to_vec();
        if let Some(models) = models_dir {
            let models = models.to_string_lossy().into_owned();
            env.push(("HF_HOME".to_owned(), models.clone()));
            env.push(("TORCH_HOME".to_owned(), models));
        }
        env
    }

    /// Demucs downloads whatever it cannot load; the check before the split covers its legacy
    /// source and this shuts the Hugging Face one.
    fn split_env_vars(&self) -> Vec<(String, String)> {
        vec![("HF_HUB_OFFLINE".to_owned(), "1".to_owned())]
    }

    fn progress(&self, line: &str) -> Option<u32> {
        parse_pct(line)
    }

    fn output_dir(&self, out_dir: &Path, model: &str) -> PathBuf {
        out_dir.join(model)
    }

    fn classify(&self, tail: &[String], killed_by_signal: bool) -> SepError {
        let text = tail.join("\n").to_lowercase();
        let oom = [
            "out of memory",
            "can't allocate memory",
            "not enough memory",
        ];
        let decode = [
            "loadaudioerror",
            "could not read the file",
            "ffmpeg could not",
        ];
        if oom.iter().any(|p| text.contains(p)) || killed_by_signal {
            SepError::new(
                "E_SEP_OOM",
                "Separation ran out of memory. Retry with lower memory use?",
                true,
            )
            .with_details(tail)
        } else if decode.iter().any(|p| text.contains(p)) {
            SepError::new(
                "E_SEP_DECODE",
                "The audio could not be read for separation.",
                false,
            )
            .with_details(tail)
        } else {
            SepError::new("E_SEP_FAILED", "Separation failed.", true).with_details(tail)
        }
    }
}
